import {
  type FederatedIdentity,
  type FederatedIdentityStore,
  type FederatedProfileSnapshot,
  type NewFederatedIdentity,
  UserAuthError,
  type UserService,
  pickDefinedProfile,
} from "@aooth/user";
import { OAuthError } from "./errors";
import {
  type FederatedPolicy,
  type NormalizedProfile,
  type ProviderAccountPolicy,
  type ResolveOutcome,
  type ResolvedFederatedPolicy,
  resolveFederatedPolicy,
} from "./types";

export interface FederatedLoginServiceDeps<T extends object = object> {
  /** Concrete user orchestrator (RFC: idp depends on the concrete class). */
  users: UserService<T>;
  /** The account-linking store from `@aooth/user` (memory or atscript-db). */
  federated: FederatedIdentityStore;
  /** Account-matching policy (RFC §4). Safe defaults applied. */
  policy?: FederatedPolicy;
}

export interface ResolveUserOptions<T extends object = object> {
  /** Fields of the app for the account that is about to be created. */
  prepare?: () => Partial<T> | undefined | Promise<Partial<T> | undefined>;
}

const isTaken = (err: unknown): boolean =>
  err instanceof UserAuthError && err.type === "ALREADY_EXISTS";

/**
 * The core federated-login logic (RFC §3.5): map a verified provider profile to
 * an aooth user id. Pure orchestration over `UserService` + `FederatedIdentityStore`
 * — no HTTP, no workflow, no token issuance (those are phase 3). Account-state
 * gating, MFA, and consent are NOT done here; they run as the existing login
 * workflow tail after the phase-3 `oauth-exchange` step sets the subject.
 *
 * Generic over the user shape `T` so a consumer's `UserService<DemoUser>` plugs
 * in directly; `resolveUser` only reads base `UserCredentials` fields.
 */
export class FederatedLoginService<T extends object = object> {
  private readonly users: UserService<T>;
  private readonly federated: FederatedIdentityStore;
  readonly policy: ResolvedFederatedPolicy;

  constructor(deps: FederatedLoginServiceDeps<T>) {
    this.users = deps.users;
    this.federated = deps.federated;
    this.policy = resolveFederatedPolicy(deps.policy);
  }

  /**
   * Resolve a verified {@link NormalizedProfile} to an outcome (decision #1):
   *
   * 1. **Known** `(provider, subject)` → `linked`. From here on, `allowSignup`
   *    and `emailMatch` of the provider win over the policy, and one with
   *    `emailDomains` must vouch for the address: else `denied`, without a look
   *    whether somebody has it.
   * 2. **Email match** (fresh verified email via `findByHandle`):
   *    - `auto-link-if-verified` + trusted + verified → link → `auto-linked`;
   *    - otherwise (incl. `require-interactive-link`, or auto-link conditions
   *      unmet) → `needs-link` (caller completes via {@link linkIdentity}).
   *    - `create-separate` ignores the match and falls to (3).
   * 3. **New** → `denied` if `allowSignup === false`; else create + activate +
   *    link → `created`. Of two first sign-ins at once one is `created`; the
   *    other removes the account it made and is `linked` to that one.
   *
   * Every resolved outcome (`linked`/`auto-linked`/`created`) stamps
   * `lastLoginAt` + refreshes the row's display snapshot via `touchLogin`.
   *
   * @param opts.prepare Fields of the app for a new account, e.g. its required
   *   columns. Called for (3) only, before anything is written: when it throws,
   *   there is no account.
   */
  async resolveUser(
    profile: NormalizedProfile,
    opts: ResolveUserOptions<T> = {},
  ): Promise<ResolveOutcome> {
    // 1. Known identity — the hot path.
    const known = await this.federated.find(profile.provider, profile.subject);
    if (known) {
      await this.touch(profile);
      return { kind: "linked", userId: known.userId, isNew: false };
    }

    const { accountPolicy } = profile;
    if (accountPolicy?.emailDomains && profile.emailVerified !== true) {
      return { kind: "denied", reason: profile.email ? "email-not-trusted" : "email-unavailable" };
    }
    const emailMatch = accountPolicy?.emailMatch ?? this.policy.emailMatch;

    // 2. Email match — only meaningful with a fresh email and not create-separate.
    if (profile.email && emailMatch !== "create-separate") {
      const candidate = await this.ownerOf(profile.email);
      if (candidate) {
        if (emailMatch === "auto-link-if-verified" && this.canAutoLink(profile)) {
          await this.federated.link(this.newIdentity(profile, candidate.id));
          await this.touch(profile);
          return { kind: "auto-linked", userId: candidate.id, isNew: false };
        }
        // require-interactive-link, or auto-link conditions unmet → never silently
        // merge or duplicate; surface the candidate for proof-of-control.
        return { kind: "needs-link", candidateUserId: candidate.id };
      }
    }

    // 3. New account.
    if (!(accountPolicy?.allowSignup ?? this.policy.allowSignup))
      return { kind: "denied", reason: "signup-disabled" };
    const extras = await opts.prepare?.();
    let userId: string;
    try {
      userId = await this.createFederatedUser(profile, extras);
    } catch (err) {
      // The name is free by now: somebody has a unique column of `extras`.
      if (!isTaken(err)) throw err;
      return { kind: "denied", reason: "account-exists" };
    }
    // A federated signup IS the activation — the IdP vouched for the identity,
    // so the phase-3 active/locked gate would otherwise reject the fresh
    // (inactive-by-default) account.
    await this.users.activateAccount(userId);
    try {
      await this.federated.link(this.newIdentity(profile, userId));
    } catch (err) {
      if (!isTaken(err)) throw err;
      // Another first sign-in of this person was faster: go on in its account,
      // without the one made here.
      const winner = await this.federated.find(profile.provider, profile.subject);
      if (!winner) throw err;
      await this.users.deleteUser(userId);
      await this.touch(profile);
      return { kind: "linked", userId: winner.userId, isNew: false };
    }
    await this.touch(profile);
    return { kind: "created", userId, isNew: true };
  }

  /**
   * Complete an interactive link (the `needs-link` outcome): attach
   * `(provider, subject)` to an **already-authenticated** `userId`. Idempotent
   * when it is already that user's. Throws `UserAuthError('ALREADY_EXISTS')`
   * when the identity is already linked to a DIFFERENT user — the
   * confused-deputy / account-injection guard (RFC §4).
   *
   * Pass the whole profile of `exchange()`: when its provider has
   * `emailDomains`, it must vouch for the address, and the address must be a
   * handle of `userId`, else `OAuthError('EMAIL_NOT_TRUSTED')`. The way there
   * can be started from any page, and who runs the provider controls the rest.
   *
   * The CSRF / state↔session-userId binding that proves the request truly
   * speaks for `userId` is the phase-3 controller's responsibility.
   */
  async linkIdentity(params: {
    provider: string;
    subject: string;
    userId: string;
    profile?: FederatedProfileSnapshot & { accountPolicy?: ProviderAccountPolicy };
  }): Promise<FederatedIdentity> {
    const existing = await this.federated.find(params.provider, params.subject);
    if (existing) {
      if (existing.userId === params.userId) {
        await this.federated.touchLogin(
          params.provider,
          params.subject,
          params.profile ? pickDefinedProfile(params.profile) : undefined,
        );
        return existing;
      }
      throw new UserAuthError(
        "ALREADY_EXISTS",
        "This provider account is linked to a different user",
      );
    }
    if (params.profile?.accountPolicy?.emailDomains) {
      const { email, emailVerified } = params.profile;
      const owner = email && emailVerified === true ? await this.ownerOf(email) : undefined;
      if (owner?.id !== params.userId) throw new OAuthError("EMAIL_NOT_TRUSTED");
    }
    const rec: NewFederatedIdentity = {
      provider: params.provider,
      subject: params.subject,
      userId: params.userId,
      ...(params.profile ? pickDefinedProfile(params.profile) : {}),
    };
    return this.federated.link(rec);
  }

  /** Whether the user has a linked provider account to sign in with. */
  async hasIdentity(userId: string): Promise<boolean> {
    return (await this.federated.listForUser(userId)).length > 0;
  }

  /** Whether this provider account is (still) linked to the user. */
  async isLinked(link: { provider: string; subject: string; userId: string }): Promise<boolean> {
    return (await this.federated.find(link.provider, link.subject))?.userId === link.userId;
  }

  // --- internals -------------------------------------------------------

  /**
   * The user with `email` as a stored handle. The lookup may match loosely (a
   * database collation): only an account whose stored handle IS this email is a
   * match — a look-alike address, verified or not, is someone else's.
   */
  private async ownerOf(email: string) {
    const user = await this.users.findByHandle(email);
    return user && this.users.storedHandle(user, email) !== undefined ? user : undefined;
  }

  /** Email-verified AND the provider is explicitly trusted (RFC §4), here or in its own options. */
  private canAutoLink(profile: NormalizedProfile): boolean {
    return (
      profile.emailVerified === true &&
      (profile.accountPolicy?.emailMatch === "auto-link-if-verified" ||
        this.policy.trustEmailVerifiedFrom.includes(profile.provider))
    );
  }

  /**
   * Create a fresh user for an unmatched identity, under the policy username or,
   * when somebody can be found by that name already, under the federated-unique
   * `${provider}:${subject}`. A name wins over the email column in
   * `findByHandle`: one that is another user's address would take over their
   * sign-in and recovery. Deliberately does NOT set the account `email`
   * handle — promoting a provider email to the unique login handle is a gated
   * phase-3 concern; the verified email is kept on the federated row instead.
   */
  private async createFederatedUser(
    profile: NormalizedProfile,
    extras: Partial<T> | undefined,
  ): Promise<string> {
    const desired = this.policy.usernameStrategy(profile);
    const fallback = `${profile.provider}:${profile.subject}`;
    const username = (await this.users.findByHandle(desired)) ? fallback : desired;
    try {
      return (await this.users.createUser(username, undefined, extras)).id;
    } catch (err) {
      // Another one took the name in the meantime.
      if (isTaken(err) && username !== fallback) {
        return (await this.users.createUser(fallback, undefined, extras)).id;
      }
      throw err;
    }
  }

  private newIdentity(profile: NormalizedProfile, userId: string): NewFederatedIdentity {
    return {
      provider: profile.provider,
      subject: profile.subject,
      userId,
      ...pickDefinedProfile(profile),
    };
  }

  private touch(profile: NormalizedProfile): Promise<void> {
    return this.federated.touchLogin(
      profile.provider,
      profile.subject,
      pickDefinedProfile(profile),
    );
  }
}

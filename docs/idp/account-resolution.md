---
description: Google says who somebody is - which account do they get? Known, new, or the one with the same address; user names, trust in an email address, and the settings that let strangers in.
---

# Which Account a Sign-In Gets

`resolveUser()` takes the checked profile of a provider and answers with one of your accounts:

```ts
import { FederatedLoginService, type NormalizedProfile } from "@aooth/idp";
import { FederatedIdentityStoreMemory, UserService, UserStoreMemory } from "@aooth/user";

const users = new UserService(new UserStoreMemory());
const logins = new FederatedLoginService({
  users,
  federated: new FederatedIdentityStoreMemory(),
  policy: { allowSignup: false },
});

export const accountOf = (profile: NormalizedProfile) => logins.resolveUser(profile);
```

In a Moost app the sign-in flow calls it, and you give only the [policy](#policy).

| Question, in this order                                                                                                       | Answer                                                                 | `kind`                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------ |
| Is this provider account connected with a user?                                                                               | that user                                                              | `linked`                             |
| Does a user have this email address?                                                                                          | the user must [prove](/moost/oauth-linking) that it is the same person | `needs-link`, with `candidateUserId` |
| the same, with `auto-link-if-verified`                                                                                        | that user, connected from now on                                       | `auto-linked`                        |
| Neither, and `allowSignup` is on                                                                                              | a new account, active and without a password                           | `created`                            |
| Neither, and it is off                                                                                                        | nobody                                                                 | `denied`                             |
| A provider with [`emailDomains`](./providers#account-settings) and an address that does not count, before the second question | nobody                                                                 | `denied`                             |

A user "has" an address if it is their user name, or stands in the column with [`@aooth.user.email`](/guide/atscript-db#email-and-phone). How strictly the letters are compared is up to your database: SQLite does not find `ana@shop.example` for `Ana@shop.example`.

If your user table has columns that every row needs, `roles` for example, pass them for a new account: `resolveUser(profile, { prepare: () => ({ roles: [] }) })`. In Moost that is [`prepareUser()`](/moost/oauth#signup).

`resolveUser()` does not look whether the account is locked or deactivated, and asks for no second factor. The flow in Moost does both afterwards. [Without Moost](./without-moost) you do it.

## The policy {#policy}

| Field                    | Default                                              | Meaning                                                                                                                  |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `allowSignup`            | `true`                                               | who is unknown gets an account                                                                                           |
| `emailMatch`             | `"require-interactive-link"`                         | what happens when a user has the address already                                                                         |
| `trustEmailVerifiedFrom` | `[]`                                                 | ids of the providers for `auto-link-if-verified`. It has no other effect                                                 |
| `usernameStrategy`       | the address if it is verified, else `google:110169…` | the user name of a new account. If somebody has it already, as user name or as address, the account gets the second form |

::: danger `allowSignup` is on by default
Everybody with a Google account can then create an account in your app. The switch for [sign-up with a password](/moost/signup) does not change that. Set `false` if people come by invitation, or [check the organization](/moost/oauth#one-company).
:::

A provider can have its own `allowSignup` and `emailMatch`, in [its options](./providers#account-settings). They win over the policy. `auto-link-if-verified` in the options of a provider needs no entry in `trustEmailVerifiedFrom`.

## The same address: three ways {#email-match}

- **`"require-interactive-link"`** asks for a proof. Keep it if you are not sure.
- **`"create-separate"`** ignores the address and makes a second account. The two never meet, unless the user [connects them](/moost/oauth-linking#connect).
- **`"auto-link-if-verified"`** connects without a question, if the provider is in `trustEmailVerifiedFrom` and says that the address is verified. In all other cases it asks for the proof.

::: danger `auto-link-if-verified` can hand an account to an attacker
Somebody creates an account with the address of Ana, and a password of their own. Later Ana signs in with Google, and lands **in this account**. The password of the attacker goes on working, and they read all that Ana does.

So use it only if nobody can have an address that they did not prove:

- Accounts are made by [sign-up](/moost/signup), which sends a code, by an [invite](/moost/invites), or by your own staff. An account where the user simply typed an address breaks the rule.
- The column with `@aooth.user.email` counts like the user name. Users must not write it themselves, in a profile form for example, before a code has confirmed the new address.
:::

## Trust in an address {#email-trust}

Google and Apple check who owns an address. A directory of a partner company perhaps does not, and still says `email_verified: true`. Then its administrator can make up a user `ceo@shop.example`. If nobody has this address yet, the new account gets three things that look proven:

- the user name `ceo@shop.example`, which is a name for the sign-in and for "forgot password"
- `account.verifiedEmail`, the address for security notices
- `emailVerified: true` in `prepareUser()`, from which your code may derive a role

`trustEmailVerifiedFrom` does not prevent that. If the provider belongs to a company, name the [domains of its addresses](./providers#account-settings): then nothing outside of them counts.

If you cannot name domains, set two things for the provider. The user names, in the policy:

```ts
import type { FederatedPolicy, NormalizedProfile } from "@aooth/idp";

const checksAddresses = new Set(["google", "apple"]);

export const policy: FederatedPolicy = {
  usernameStrategy: ({ provider, subject, email, emailVerified }: NormalizedProfile) =>
    checksAddresses.has(provider) && emailVerified && email ? email : `${provider}:${subject}`,
};
```

And the other two, in your [sign-in class](/moost/flow-setup) of a Moost app:

```ts
protected override resolveFederatedEmailTrust(ctx: AuthWfCtx, profile: FederatedProfileSnapshot) {
  const checked = checksAddresses.has(ctx.oauth?.provider ?? "");
  return checked && super.resolveFederatedEmailTrust(ctx, profile);
}
```

## User names and addresses {#user-names}

- **Build a name only from the verified address or from `subject`.** `displayName` and other claims are free text: a stranger can write the address of Ana there, before Ana has an account.
- The name does not follow later changes at the provider. The address, name and picture in the table of the connected accounts are updated at each sign-in; use them only to show them.
- The address is not written to your own email column. Return it from [`prepareUser()`](/moost/oauth#signup) if you want it there, and only when `emailVerified` is `true`.
- An account without a password can get one by [recovery](/moost/recovery), if it has an address.

## Connect an account yourself {#link}

After you made sure who the user is, for example by their password:

```ts
await logins.linkIdentity({
  provider: profile.provider,
  subject: profile.subject,
  userId, // from the session, never from the request
  profile,
});
```

Pass the whole `profile`, because the settings of its provider are in it. With [`emailDomains`](./providers#account-settings), a provider can be connected only if it vouches for the address, and the address is a user name or a stored address of `userId`: else it throws `OAuthError` with the type `EMAIL_NOT_TRUSTED`.

If the provider account belongs to another user already, it throws `UserAuthError` with the type `ALREADY_EXISTS`. For the same user it changes nothing.

## Where the connections are {#the-account-linking-table-federatedidentitystore}

In production, `FederatedIdentityStoreAtscriptDb` from `@aooth/user/atscript-db` keeps them in a [table](/moost/oauth#_2-the-table-and-the-providers); `FederatedIdentityStoreMemory` is for tests. A provider account belongs to at most one user. When you delete a user, call `deleteAllForUser(userId)`.

## State and PKCE {#pkce-signed-state}

`providers.signState()` and `verifyState()` protect the way to the provider and back, for ten minutes. In a Moost app you never call them. [Use It Without Moost](./without-moost) shows how they work together.

## Errors {#errors}

An `OAuthError` has a `type`. Users should see the same text for all of them.

| `type`                           | What happened                                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_CONFIG`                 | an option is missing, a key cannot be read, or the `issuer` is not the one that the provider names                               |
| `UNKNOWN_PROVIDER`               | no provider with this id                                                                                                         |
| `STATE_INVALID`, `STATE_EXPIRED` | the `state` is not from you, or older than ten minutes                                                                           |
| `EXCHANGE_FAILED`                | the provider refused the code, or could not be reached                                                                           |
| `JWKS_FAILED`                    | the keys or the settings of the provider could not be read. Nobody gets in meanwhile. Watch this one: it is an outage, no attack |
| `EMAIL_NOT_TRUSTED`              | [`linkIdentity()`](#link): the provider does not vouch for the address, or it is not one of this user                            |
| `ID_TOKEN_INVALID`               | the ID token failed [a check](./providers#checks)                                                                                |

## Next steps

- [Connect Provider Accounts](/moost/oauth-linking)
- [Use It Without Moost](./without-moost)
- [API](/api/idp)

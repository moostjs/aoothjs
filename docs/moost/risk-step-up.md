---
description: Ask for the second factor again when a sign-in looks suspicious, for example from another country - and refuse it when the account has no second factor.
---

# Ask Again on Suspicious Sign-Ins

A [trusted device](./devices) skips the second factor. If the sign-in comes from a new country, you may want it all the same. `resolveRiskStepUp()` is asked after the second factor, or in its place on a trusted device, and may demand it once more. You write the rule. This one compares countries:

```ts
// src/sign-in.ts
import type { CredentialMetadata } from "@aooth/auth";
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { useHeaders } from "@wooksjs/event-http";
import { Controller, Inherit } from "moost";

declare module "@aooth/auth" {
  interface CredentialMetadata {
    country?: string;
  }
}

const country = () => useHeaders()["cloudfront-viewer-country"] as string | undefined;

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  // keep the country with every session
  protected override resolveIssueMetadata(ctx: AuthWfCtx): CredentialMetadata | undefined {
    return { ...super.resolveIssueMetadata(ctx), country: country() };
  }

  protected override async resolveRiskStepUp(ctx: AuthWfCtx) {
    const here = country();
    const sessions = await this.auth.listSessions(ctx.subject!);
    const known = sessions.map((session) => session.metadata?.country).filter(Boolean);
    if (!here || known.length === 0 || known.includes(here)) return { require: false };
    await this.sendSecurityAlert(ctx, "new-country", { country: here });
    return { require: true, reason: "new-country" };
  }
}
```

- The session of this sign-in does not exist yet, so the list has only the older ones, the newest first.
- The list needs sessions in a store that [can list them](/auth/stores). In a database, `country` must be in [the metadata column](/auth/store-database#metadata-column-options-and-the-fail-closed-rule), or every sign-in fails.
- `@wooksjs/event-http` comes with `@moostjs/event-http`; with pnpm, [add it](/guide/installation#pnpm) to your project.
- For a rule by distance and time, `haversineKm(a, b)` from `@aooth/auth-moost` gives the kilometres between two `{ lat, lon }`. Aooth has no database of places and no limits of its own.

::: warning Who sets the header?
CloudFront writes this header, but somebody who reaches your server without CloudFront can write it too. Close that way, or do not trust the header.
:::

## What the demand does {#what-it-does}

| The user                                    | After `require: true`                                              |
| ------------------------------------------- | ------------------------------------------------------------------ |
| is on a trusted device                      | shows the second factor. The device stays trusted                  |
| has just shown the second factor            | shows it once more: two codes in a row                             |
| has none, mode `"optional"` or `"required"` | must set one up. "Skip for now" is gone                            |
| has any, mode `"disabled"`                  | signs in as usual. The log says once that the demand had no effect |

There is at most one extra round in a sign-in. To spare users the second code, ask only on trusted devices, with this first line in the method:

```ts
if (!ctx.trust?.deviceTrustToken) return { require: false };
```

::: danger It does not stop a thief when the account has no factor
Whoever has only the password then sets up a factor of their own, and is in. An extra round protects accounts that have a factor already. For the others, refuse the sign-in.
:::

## Refuse instead {#refuse}

Throw in `afterLogin()`. It runs at the end of each sign-in, in every mode, and before the session exists:

```ts
protected override async afterLogin(ctx: AuthWfCtx) {
  if (await this.isSuspicious(ctx)) {
    await this.sendSecurityAlert(ctx, "sign-in-refused");
    throw new HttpError(403, "We could not sign you in. Please contact support.");
  }
}
```

`isSuspicious()` is your method, with the same comparison as above. Do not use `resolveRiskStepUp()` for this: with the mode `"disabled"` an error in it is ignored, and after the first demand it is not even called.

Users travel. Tell them how to get in, for example with a [password reset](./recovery) or through your support.

## Send an alert {#alert}

`sendSecurityAlert(ctx, reason, context)` sends the kind `security-alert` through [`deliver()`](./flow-setup#deliver). `reason` is a word for your template, `context` holds the values for it. It goes to [the address for notices](./devices#security-notices), and does nothing if there is none.

## Next steps

- [Trusted and Known Devices](./devices)
- [Two-Factor Sign-In](./mfa-policy)
- [Run Code After Sign-In or Signup](./flow-hooks)

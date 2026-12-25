---
description: The limits of codes sent by email and SMS - length, lifetime, wrong attempts, resends and budgets - with the options to change them, and what an attacker can still do.
---

# One-Time Codes

All codes that the flows send by email or SMS follow the same rules: for the second factor, a forgotten password, a sign-up, a new address, and to connect a provider account. Codes of an authenticator app are different: they count for the [lock](./lockout).

## The limits {#limits}

The options are in the group `mfa` of the [constructor options](./config#authworkflowopts). Times are in milliseconds.

| Rule                                                         | Default                   | Option                     |
| ------------------------------------------------------------ | ------------------------- | -------------------------- |
| Digits. The forms accept 4 to 12                             | 6                         | `pincodeLength`            |
| A code works for                                             | 5 minutes                 | `pincodeTtlMs`             |
| Wait before the next code to the same address, per client IP | 60 seconds                | `pincodeResendTimeoutMs`   |
| Wrong attempts for one code                                  | 5                         | `pincodeMaxAttempts`       |
| Wrong codes for one address, per client IP                   | 10 an hour                | `pincodeMaxFailures`       |
| Wrong codes for one address, from everywhere                 | 100 an hour               | `pincodeMaxFailuresGlobal` |
| Codes sent to one address, from everywhere                   | 10 an hour                | `pincodeMaxSendsGlobal`    |
| The hour in the last three rows                              | 1 hour from the first one | `pincodeFailureWindowMs`   |

```ts
super({ mfa: { pincodeTtlMs: 10 * 60_000, pincodeMaxAttempts: 3 } }, users, auth, consents);
```

If the [rate limit](./rate-limit) is installed, two more rules count the messages: [`aooth.send`](./rate-limit-bundled) per client IP, and `aooth.send-user` per account.

## What the user gets {#answers}

| Case                                                             | Answer                                                                                               |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| A wrong code                                                     | the form again: "Invalid code"                                                                       |
| The fifth wrong one, and every code after it, also the right one | the form again: "Too many invalid attempts. Please request a new code."                              |
| Too old, or used before                                          | the form again: "Code expired"                                                                       |
| "Resend code" during the wait                                    | the form again: "Please wait 60s before requesting a new code."                                      |
| A new run during the wait, or more than 10 messages in the hour  | the form for the code, with the hint that no code was sent. An earlier code does not work here       |
| More than 10 wrong codes in the hour                             | `429 AOOTH_CODE_LIMIT_REACHED`. The run is over, and new ones get the same until the hour has passed |

When no code was sent, the context of the form has `public.pincode.notSent` in place of `sentTo`. A client of your own must show it, or people wait for a code that does not come.

## What a code is good for {#binding}

- **Once.** After the right answer the code is used up, also for a copy of the token.
- **For one purpose, account and address.** If the address changes meanwhile, the code is refused.
- **Nobody reads it in your database.** The waiting run holds only a keyed hash.

The key comes from [`wfStateSecret()`](./flow-setup#trigger), so all instances need the same one. To use another secret for codes, override `pincodeSecret()` in the same class.

::: warning Share the counters
The counters are in memory by default. With several instances each one counts for itself, so an attacker has more attempts. [Put them in Redis](./flow-setup#several-instances).
:::

## Per client IP {#client-ip}

Behind a proxy all users have the address of the proxy, and then one attacker uses up the attempts of everybody. Set [`trustProxy`](./client-ip). An IPv6 address counts as its network (`/64`).

## The address counts, not the account {#identifier}

For a forgotten password and a sign-up the limits belong to the typed text, without spaces around it and in lower case. So an unknown address answers like a known one. Someone who can use the username and the email address has the limits for each of them.

## What an attacker can still do {#what-remains}

- **Keep somebody from a password reset or a sign-up.** Whoever asks for a code every minute has used up the 10 messages of an address after ten minutes. For the rest of the hour nobody gets a code there. A higher limit makes that harder, but allows more guesses and more unwanted messages. The codes of the second factor are counted apart.
- **With the password, use up the codes of the second factor** of that user. An authenticator app is not affected.
- **Guess.** 10 messages with 5 attempts each are 50 guesses an hour, at a million codes. That takes two years on average. With 4 digits it takes about a week, so do not shorten the codes.

## Next steps

- [Set Up the Flows](./flow-setup): send the codes, share the counters
- [Limits of the Auth Routes](./rate-limit-bundled)
- [Codes by Email and Recovery Codes](/user/one-time-codes): without the flows

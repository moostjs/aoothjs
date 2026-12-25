---
description: Accounts, passwords, locks and second factors in any Node.js server - in memory, in your database, with or without Moost.
---

# Users and Passwords

`@aooth/user` keeps your accounts. It hashes and checks passwords, locks an account after too many wrong tries, and checks the codes of authenticator apps. It works in every Node.js server, with or without Moost, and needs no other package.

```bash
npm install @aooth/user
```

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

const users = new UserService(new UserStoreMemory()); // lost at a restart, for development

const ana = await users.createUser("ana", "correct horse");
await users.activateAccount(ana.id); // a new account cannot sign in before this

const { user, mfaRequired } = await users.login("ana", "correct horse");
user.id; // use this id everywhere, the name can change
mfaRequired; // false: Ana has no second factor
```

It has no routes, sends no mail, and does not keep anybody signed in. For that see [Sessions and Tokens](/auth/), and [Use It Without Moost](/auth/plain-node) for a small server with both.

In a Moost app the [sign-in flows](/moost/workflows) make these calls for you. You choose the options and the store, and need the pages below for your own code: a script that creates users, or a page for administrators.

## Accounts and passwords

- [Create Users and Check Passwords](./service)
- [Login Names](./find-users): sign in with an email address or phone number, and find the right account
- [Change and Confirm a Password](./change-password), also for another user
- [Lock Accounts](./lockout)
- [Password Hashing](./password): cost, pepper, old passwords, expiry
- [Password Rules](./policy): length, characters, rules of your own, and how to show them in a form

## Second factors

- [Authenticator Apps (TOTP)](./mfa)
- [Codes by Email and Recovery Codes](./one-time-codes)
- [Passkeys](./passkeys): sign in without a password, or as a second factor
- [Trusted Devices](./trusted-devices): skip the second factor on a known device

## Storage

- [The User Record](./credentials): every field, and which may leave the server
- [Where Users Are Stored](./stores): memory or your database
- [Write Your Own User Store](./store-custom)

## Reference

- [Errors](./errors)
- [API: @aooth/user](/api/user)

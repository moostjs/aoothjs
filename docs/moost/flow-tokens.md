---
description: Every form of a flow comes with a token called wfs. When it changes, when it dies, how long a user can wait at a form, and what a client of your own must do with it.
---

# The Token of a Run

Each answer of a flow has a token, `wfs`. The next request sends it back, and so the server knows which run goes on. Whoever has the token has the run: treat it like a password. The [components](./spa-components) handle it for you. Read this page if you write a client of your own, or wonder about a `410`.

## Rules for a client {#client}

1. **Send the newest token.** Take `wfs` from every answer, also when the same form comes again.
2. **Keep it in `sessionStorage`** if a reload shall go on with the flow. Not in the address: it would end up in the history and in logs.
3. **On `410`, start again.** The token is used up or too old. Trying once more does not help.
4. **Send one request at a time.** Of two with the same token one wins, the other gets `410`.

After a link was opened, the token from the address is only the first one. Remove it from the address after the first answer. Else a reload sends it again, and it may be dead by then.

## Where the state is {#where}

|                                                                                                                                     | The state is                                                                            | The token                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| until the first form was answered well: the password, the address of a recovery or sign-up, the proof in [Manage MFA](./manage-mfa) | encrypted in the token. So nothing is stored for people who only look at the login page | works more than once, and does not expire before the first proof |
| from then on                                                                                                                        | in [your table](./flow-setup#state)                                                     | works for one answer. A wrong answer keeps it alive              |

This is so **with** `storeStrategy()` in your `Trigger`. Without it the state stays with the client until the end, and that is [not safe](./flow-setup#state). A [flow of your own](./trigger#own-flow) stays in the first row until a step calls `swapStrategy("store")`.

You see it in the token: `encapsulated.…` is held by the client, `store.…` by your table. Do not build on more than that.

The login form itself holds nothing worth stealing, so it may wait for ever. The [form of an invite](./invite-resend#open-form) remembers the shop it was opened for. For a limit, override `wfStateEncapsulatedTtlMs()` in your `Trigger`.

## When it changes {#renewal}

- when the state moves into your table
- when a link goes out: the link has its own, and the page that asked for it gets none
- **after each secret that was right**: a password, a code, a code of the app, a new password

The last rule stops a trick. Somebody starts a password reset for Ana, and sends her the page. Ana types the code from her mail. With the old token the other person could now set the password. But only the answer to Ana's request has the new one.

In a step of your own that checks a secret, call [`renewStateToken()`](./custom-steps#secret).

## How long a form waits {#paused-state-lifetime}

| The run waits at                                                                            | It ends                                                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| an [invite link](./invite-delivery), and the forms until the password is set                | 7 days after the invite was sent. Opening it does not make it longer                                                |
| the forms of an invite after the password                                                   | after `defaultTtl`, and with the link at the latest                                                                 |
| each form of a [recovery](./recovery), after the address was sent                           | after an hour, `recoveryStateTtlMs`. A wrong code does not start it again, a reload does                            |
| a [sign-in or recovery link](./magic-link-flow), and its form "Continue as …"               | after 15 minutes, `magicLinkTtlMs`                                                                                  |
| everything else in your table: second factor, terms, sign-up, profile pages, your own flows | after the [`defaultTtl`](https://moost.org/wf/state#how-long-a-run-can-wait) that you give to `HandleStateStrategy` |
| any form after the first proof: a password, a link, a code, a passkey, a provider           | 24 hours after that proof at the latest. The next form does not start it again                                      |
| a form whose state the client holds, before that                                            | never                                                                                                               |

::: warning Give `defaultTtl`
Without it, sign-ins that nobody finished wait up to 24 hours, and forms before the first proof for ever. An hour is a good value. Expired rows are not deleted by themselves: see [the list for production](./setup#production).
:::

A [code](./codes) has a shorter life of its own. For a step that you add, `@StepTTL(ms)` from `@moostjs/event-wf` sets the time. It does not change the times of invites and recoveries in this table.

## Next steps

- [Set Up the Flows](./flow-setup#trigger): the table
- [Error Codes](./error-codes): all answers of a flow
- [Client side](https://ui.atscript.dev/workflows/client) of the forms, and the [exact rules of tokens](https://wooks.moost.org/wf/tokens)

---
description: What the two Moost packages of Aooth add to an app, with links to each topic - sign-in flows, sessions, permissions, provider sign-in and more.
---

# Aooth in a Moost App

Two packages connect Aooth with [Moost](https://moost.org). `@aooth/auth-moost` signs users in and guards the routes. `@aooth/arbac-moost` checks the permissions. In your controllers they look like this:

```ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { Public, UserId } from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("reports")
@ArbacResource("reports")
export class ReportsController {
  @Get("sales")
  @ArbacAction("read") // the role needs "read" on "reports"
  sales(@UserId() userId: string) {
    return { for: userId };
  }

  @Get("health")
  @Public() // no sign-in, no permission
  health() {
    return "ok";
  }
}
```

A route without a mark is closed. New here? Start with the [Quick Start](/guide/quick-start).

## Set up

- [Wire the App](./setup): services, interceptors, controllers, and the list for production
- [Roles and Attributes of a User](./atscript): how the permission check knows the user
- [Cache the User Record](./user-cache): fewer reads of the user table
- [Cookies and CSRF](./cookies): stay signed in, tokens for mobile apps, requests from other sites
- [Replace a Form](./forms): your own fields and labels
- [Options](./config): every option with its default

## Sign users in

- [Sign-In Flows](./workflows): sign-in, sign-up, forgotten password, change password
- [Two-Factor Sign-In](./mfa-policy): who needs a second factor
- [Invites](./invites): let administrators invite people
- [Sign In with Google, GitHub or Apple](./oauth)
- [Company Sign-In (SSO, SAML)](./company-sign-in)
- [Be the Sign-In for Other Apps](./authorization-server): your command line tool, your services, MCP connectors

## Guard the routes

- [Require a Signed-In User](./auth-guard)
- [Protect Routes](./arbac-authorize): permissions for your own routes
- [Tables with Permissions](./db-controllers): rows and columns by role
- [Limit Requests](./rate-limit): rate limits, also for the bundled routes
- [Audit Log](./audit)

## Sessions and pages

- [Sign-Out, Refresh and Status](./controllers)
- [Active Sessions Page](./sessions)
- [Render the Forms](./spa-components): with Vue or React
- [Messages and Languages](./messages)

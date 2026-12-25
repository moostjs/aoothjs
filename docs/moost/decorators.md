---
description: All decorators of Aooth in one table - what each one does, where it goes, and which package has it.
---

# Decorators

| Decorator                                                               | On            | Effect                                                                                                                                                                |
| ----------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@Public()`](./auth-guard)                                             | class, method | no sign-in and no permission needed. A user who is signed in is still known. The ready routes of [tables with permissions](./db-controllers) go on checking the roles |
| [`@UserId()`](./auth-guard)                                             | parameter     | the id of the signed-in user. Without one, a `401`                                                                                                                    |
| [`@AuthGuarded(options?)`](./auth-guard)                                | class, method | installs the guard here, with options of its own. What you leave out comes from the global guard                                                                      |
| [`@RateLimit("10/1m")`](./rate-limit)                                   | class, method | the limit of a route. It counts only with `rateLimitInterceptors()` or `@RateLimited()`                                                                               |
| [`@RateLimited(options?)`](./rate-limit)                                | class, method | enforces the limits here                                                                                                                                              |
| [`@WfTrigger(options?)`](./trigger)                                     | method        | makes a route that starts and continues flows                                                                                                                         |
| [`@ArbacResource("orders")`](./arbac-authorize#which-names-a-route-has) | class, method | the resource that the permission check asks for                                                                                                                       |
| [`@ArbacAction("read")`](./arbac-authorize#which-names-a-route-has)     | method, class | the action that it asks for                                                                                                                                           |
| [`@ArbacAuthorize()`](./arbac-authorize)                                | class, method | installs the permission check here, in an app that does not have it globally                                                                                          |

The first six are in `@aooth/auth-moost`, those with `Arbac` in `@aooth/arbac-moost`. All options are in the API pages of [auth-moost](/api/auth-moost#decorators) and [arbac-moost](/api/arbac-moost#decorators).

A subclass does not inherit them. Write them again, or add [`@Inherit()`](https://moost.org/moost/subclassing) of Moost. See [Change the Bundled Routes](./extend-routes).

## What you may look for {#decorators-that-do-not-exist}

| Not there                         | Use                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `@ArbacPublic()`, `@AuthPublic()` | `@Public()`, for both                                                         |
| `@User()`                         | `@UserId()`, and load the user with `userService.getUser(id)`                 |
| `@Roles("admin")`                 | name the resource and the action, and let a [role](/arbac/builder) allow them |
| `@ArbacScopes()`                  | [`useArbacDbScope()` or `useArbac().getScopes()`](./check-in-code#scopes)     |

## In your own code {#mate-types}

To read what the decorators have set, for example for a list of public routes, use `getAuthMate()` and `getArbacMate()`. See the [API](/api/arbac-moost#getarbacmate).

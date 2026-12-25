---
description: Which Aooth packages to install, how to set up Vite, Atscript and TypeScript for them, and what is different with pnpm and with the Moost Vite plugin.
---

# Installation

For a first try, take the [Quick Start](/guide/quick-start). This page is for adding Aooth to a project that you already have.

## Packages

| You want                                                    | Install                                     |
| ----------------------------------------------------------- | ------------------------------------------- |
| sign-in for a Moost app                                     | `@aooth/user @aooth/auth @aooth/auth-moost` |
| permissions for a Moost app                                 | `@aooth/arbac @aooth/arbac-moost`           |
| sign-in with Google, GitHub, Apple or another provider      | also `@aooth/idp`                           |
| only [users and passwords](/user/), without Moost           | `@aooth/user`                               |
| only [sessions and tokens](/auth/plain-node), without Moost | `@aooth/auth`                               |
| only the [permission engine](/arbac/core), without Moost    | `@aooth/arbac`                              |
| to [sign in from a command line tool](/moost/authz-cli)     | `@aooth/login-client`, in the tool          |

A Moost app with both also needs these, because your own code imports them:

```bash
npm install moost @moostjs/event-http @moostjs/event-wf
npm install @atscript/core @atscript/typescript @atscript/db @atscript/moost-db @atscript/moost-wf
npm install -D vite unplugin-atscript typescript @types/node
```

Add the package of your database with its driver, for example `@atscript/db-postgres pg`. All of them are in the [Atscript DB docs](https://db.atscript.dev/guide/setup). For [sessions in Redis](/auth/store-redis), add `ioredis`.

::: warning `@atscript/core` and `@atscript/typescript` are normal dependencies here
The packages load parts of them while the server runs. As dev dependencies they are missing in production.
:::

You need Node.js 22.12 or newer. Keep all `@aooth/*` packages on the same version.

### pnpm {#pnpm}

With pnpm, install four more packages:

```bash
pnpm add @wooksjs/event-core @wooksjs/event-http @wooksjs/http-body @uniqu/core
```

npm puts them where the build finds them. pnpm does not, unless they are in your own `package.json`. Then the build takes a second copy of them into your server: it starts with the warning `A second copy of @wooksjs/event-core … was loaded`, and answers every request with `500`.

## Vite

The user models of Aooth are `.as` files, also inside the installed packages. Node.js cannot read them, so your server is [built with Vite](https://atscript.dev/packages/typescript/build-setup#vite):

```js
// vite.config.js
import { defineConfig } from "vite";
import atscript from "unplugin-atscript/vite";

export default defineConfig({
  plugins: [atscript()],
  ssr: { noExternal: [/^@aooth\//] }, // these packages contain .as files
});
```

```bash
npx vite build --ssr src/main.ts
node dist/main.js
```

- Without `noExternal` the server stops at the start with `Unknown file extension ".as"`.
- List only `@aooth` there, unless Vite builds [a front end too](#restart-on-every-change). With other packages in the list you can get [a second copy of the framework](https://moost.org/webapp/bundling#the-rule), as described for pnpm above.

### Restart on every change

The [Vite plugin of Moost](https://moost.org/webapp/vite) gives you a development server:

```bash
npm install -D @moostjs/vite
```

```js
// vite.config.js
import { moostVite } from "@moostjs/vite";
import atscript from "unplugin-atscript/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [atscript(), moostVite({ entry: "/src/main.ts" })],
  ssr: { noExternal: [/^@aooth\//] },
});
```

`npx vite` starts the development server, and `npx vite build` writes `dist/main.js`. Vite does not put your `.env` file into `process.env`, so set the variables in the shell.

When the plugin also builds a front end ([`middleware: true`](https://moost.org/webapp/vite#middleware-mode)), add the Atscript packages to the list: `noExternal: [/^@aooth\//, /^@atscript\//]`. Without them the finished server loads [Moost twice](https://moost.org/webapp/bundling#ssr-noexternal).

## Atscript {#atscript-codegen}

[`atscript.config.js`](https://atscript.dev/packages/typescript/configuration) stands in the root of your project. `arbacPlugin()` adds the annotations `@arbac.*` and `@aooth.*`, for example for the [roles](/moost/atscript) and the [email address](/guide/atscript-db#email-and-phone) of a user:

```js
// atscript.config.js
import arbacPlugin from "@aooth/arbac-moost/plugin";
import { defineConfig } from "@atscript/core";
import { dbPlugin } from "@atscript/db/plugin";
import ts from "@atscript/typescript";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), arbacPlugin()],
});
```

You need this plugin for these annotations also in an app that uses `@aooth/user` alone. [Your own forms](/moost/forms) need three more plugins.

```bash
npx asc
```

[The command](https://atscript.dev/packages/typescript/cli) writes the types: a `.as.d.ts` file next to each model, and `atscript.d.ts`. The code itself comes from the Vite plugin. Run the command after each change of a model, or let the [VS Code extension](https://atscript.dev/packages/vscode/) do it when you save.

::: tip For the build only
`@aooth/arbac-moost/plugin` belongs in this file only. It loads the compiler, which your server does not need.
:::

## TypeScript

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

- [The two decorator options](https://moost.org/webapp/vite#prepare-an-existing-project) are for Moost. Without the second one it does not know which class a constructor asks for.
- Run `npx asc` before `npx tsc`. Without the generated files TypeScript reports `Cannot find name 'AtscriptMetadata'`.

## Next steps

- [Your User Table](/guide/atscript-db)
- [Wire the App](/moost/setup)
- [Packages](/guide/ecosystem): every package and what you import from where

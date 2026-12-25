import llmstxtPlugin from "vitepress-plugin-llmstxt";
import { defineConfig } from "vitepress";

import { atscriptGrammar } from "./atscript-grammar";
import { sidebar } from "./sidebar";

const DESCRIPTION =
  "Authentication and authorization for the Moost and Atscript ecosystem — sessions, tokens, MFA, RBAC, ABAC, all from typed models.";

export default defineConfig({
  sitemap: { hostname: "https://aooth.moost.org" },
  // One address per page for search engines: the same as in the sitemap.
  transformHead: ({ pageData }) => {
    if (pageData.isNotFound) return [];
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "");
    const url = `https://aooth.moost.org/${path}`;
    return [
      ["link", { rel: "canonical", href: url }],
      ["meta", { property: "og:url", content: url }],
      ["meta", { property: "og:title", content: pageData.title || "Aooth" }],
      ["meta", { property: "og:description", content: pageData.description || DESCRIPTION }],
    ];
  },

  title: "Aooth",
  description: DESCRIPTION,
  lang: "en-US",
  lastUpdated: true,
  cleanUrls: true,

  vite: {
    plugins: [
      llmstxtPlugin({
        hostname: "aooth.moost.org",
      }),
    ],
  },

  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }],
    ["link", { rel: "alternate icon", href: "/favicon.svg" }],
    ["meta", { name: "theme-color", content: "#25afdb" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "Aooth" }],
  ],

  markdown: {
    theme: { light: "github-light", dark: "github-dark" },
    lineNumbers: true,
    languages: ["typescript", "javascript", "json", "bash", "vue", atscriptGrammar as any],
  },

  themeConfig: {
    logo: "/favicon.svg",
    siteTitle: false,

    nav: [
      { text: "Guide", link: "/guide/quick-start" },
      { text: "Sign-In", link: "/moost/workflows" },
      { text: "Sessions", link: "/auth/" },
      { text: "Permissions", link: "/arbac/" },
      { text: "Reference", link: "/moost/config" },
      {
        text: "Ecosystem",
        items: [
          { text: "Atscript", link: "https://atscript.dev" },
          { text: "Atscript DB", link: "https://db.atscript.dev" },
          { text: "Atscript UI", link: "https://ui.atscript.dev" },
          { text: "Atscript for Java", link: "https://java.atscript.dev" },
          { text: "Atscript OData", link: "https://odata.atscript.dev" },
          { text: "Moost", link: "https://moost.org" },
        ],
      },
    ],

    sidebar,

    socialLinks: [{ icon: "github", link: "https://github.com/moostjs/aoothjs" }],

    search: {
      provider: "local",
    },

    editLink: {
      pattern: "https://github.com/moostjs/aoothjs/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },

    footer: {
      message: "Released under the MIT License.",
      copyright: "Copyright © 2025-present Artem Maltsev",
    },
  },
});

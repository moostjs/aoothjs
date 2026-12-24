<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

/** The strongest of each kind, and the page that leads to the rest. */
type Link = [text: string, href: string];
const GROUPS: Array<[title: string, all: string, links: Link[]]> = [
  [
    "People",
    "/user/",
    [
      ["Sign in with a phone number", "/moost/recovery-and-handles#log-in-by-phone"],
      ["Trusted devices", "/user/mfa#trusted-devices"],
      ["Consent to your terms", "/moost/workflows#consent-collection-—-consentstore"],
      ["Texts in other languages", "/moost/messages"],
      ["Your own mail and SMS sender", "/auth/delivery"],
    ],
  ],
  [
    "Permissions",
    "/arbac/",
    [
      ["Allow or deny by pattern", "/arbac/concepts"],
      ["Several roles for one user", "/arbac/scopes"],
      ["Tokens with fewer rights", "/arbac/attenuation"],
      [
        "View as another role",
        "/arbac/attenuation#view-as-—-previewing-a-role-the-user-does-not-hold",
      ],
      ["TypeScript types from your roles", "/arbac/codegen"],
    ],
  ],
  [
    "Tokens",
    "/auth/",
    [
      ["Stored in memory, Redis or your database", "/auth/stores"],
      ["JWT", "/auth/tokens"],
      ["Magic links", "/auth/magic-links"],
      ["Renew tokens in the browser", "/auth/client"],
    ],
  ],
  [
    "Server",
    "/moost/",
    [
      ["Guard and decorators for routes", "/moost/auth-guard"],
      ["Rate limits", "/moost/rate-limit"],
      ["Types for your own audit log", "/moost/audit"],
      ["REST for a sessions screen", "/moost/sessions"],
      ["Sign-in for MCP connectors", "/moost/authorization-server#wiring-mcp-connectors"],
    ],
  ],
];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead title="What else you get." />
      <div class="groups show">
        <div v-for="[title, all, links] in GROUPS" :key="title">
          <h3>{{ title }}</h3>
          <ul>
            <li v-for="[text, href] in links" :key="text">
              <a :href="href">{{ text }}</a>
            </li>
          </ul>
          <p class="links">
            <a :href="all"
              >See all<span class="visually-hidden"> of {{ title }}</span></a
            >
          </p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.groups {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 32px 40px;
}
h3 {
  padding-bottom: 10px;
  border-bottom: 3px solid var(--vp-c-brand-1);
  font-size: 20px;
  font-weight: 760;
}
ul {
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
}
li a {
  display: block;
  padding: 4px 0;
  font-size: 15.5px;
  line-height: 1.45;
}
li a:hover {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
  text-underline-offset: 4px;
}
.links {
  margin: 10px 0 0;
  font-size: 15px;
}
@media (min-width: 960px) {
  .groups {
    grid-template-columns: repeat(4, 1fr);
  }
}
@media (max-width: 639px) {
  .groups {
    column-gap: 20px;
  }
  li a {
    font-size: 14px;
  }
}
</style>

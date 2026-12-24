<script setup lang="ts">
import MarkedCode from "./MarkedCode.vue";
import SectionHead from "./SectionHead.vue";

/** The workflows of `AuthWorkflow`, by the forms that a user meets. */
const FLOWS = [
  ["Sign in", ["password", "second factor"]],
  ["Sign up", ["email", "code", "password"]],
  ["Invite", ["email and roles", "link", "password"]],
  ["Forgot password", ["email", "code", "new password"]],
  ["Change password", ["current password", "new password"]],
  ["Add second factor", ["password", "QR code", "code"]],
] as const;
const OVERRIDE = `
@Inherit()
@Controller()
class MyAuth extends AuthWorkflow {
  constructor(…) { super(…); }
  protected override ‹own|resolveMfaPolicy›() {
    return {
      mode: ‹rows|"required" as const›,
      availableTransports: ["totp" as const],
      issuer: "My shop",
    };
  }
}`;
</script>

<template>
  <section class="slant night">
    <div class="inner">
      <SectionHead
        title="From sign-up to a forgotten password."
        line="Six workflows for user accounts are ready. Most decisions, such as who needs a second factor, are methods you override."
        more="/moost/workflows"
        about="the workflows"
      />
      <div class="stage show">
        <ul>
          <li v-for="[name, steps] in FLOWS" :key="name">
            <h3>{{ name }}</h3>
            <ol>
              <li v-for="step in steps" :key="step">{{ step }}</li>
            </ol>
          </li>
        </ul>
        <div class="sheet">
          <p class="file">Your rule: everyone needs an authenticator app</p>
          <MarkedCode :code="OVERRIDE" />
        </div>
      </div>
      <p class="note">Sign-up is off until you allow it.</p>
    </div>
  </section>
</template>

<style scoped>
.landing .night {
  padding-block: 92px 88px;
}
.landing .night::before {
  background: #123048;
}
.stage {
  display: grid;
  gap: 24px;
}
.note {
  margin: 20px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15px;
}
ul,
ol {
  margin: 0;
  padding: 0;
  list-style: none;
}
ul {
  display: grid;
  gap: 10px;
}
ul > li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 20px;
  margin: 0;
  padding: 12px 20px;
  border-radius: 12px;
  background: var(--vp-c-bg);
}
h3 {
  width: 180px;
  font-size: 18px;
  font-weight: 760;
}
ol {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
ol li {
  display: flex;
  align-items: center;
  margin: 0;
  padding: 3px 13px;
  border-radius: 999px;
  background: color-mix(in srgb, #6dd0ed 18%, transparent);
  color: #a9e4f6;
  font-size: 15px;
  font-weight: 600;
}
ol li:last-child {
  background: color-mix(in srgb, #ff8fca 20%, transparent);
  color: #ffb3dc;
}
.sheet {
  align-self: center;
}
@media (min-width: 640px) {
  ol li + li {
    position: relative;
    margin-left: 14px;
  }
  ol li + li::before {
    content: "";
    position: absolute;
    right: 100%;
    width: 22px;
    border-top: 2px solid #4f7f98;
  }
  .landing .sheet :deep(pre code) {
    font-size: 14.5px;
  }
}
@media (min-width: 1000px) {
  .stage {
    grid-template-columns: minmax(0, 6fr) minmax(0, 5fr);
    gap: 36px;
  }
}
</style>

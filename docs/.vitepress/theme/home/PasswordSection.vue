<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

/** ppHasMinLength(12), ppHasUpperCase(1) and ppHasNumber(1), on the password in the field. */
const RULES = [
  ["Minimum length 12", false],
  ["At least 1 uppercase character", true],
  ["At least 1 number", true],
] as const;
/** What `UserService` answers. */
const ANSWERS = [
  ["Too short", "POLICY_VIOLATION", "Password must be at least 12 characters long"],
  ["Same as now", "PASSWORD_IN_HISTORY", "Password was recently used"],
  ["Too many tries", "LOCKED", "Account is locked"],
];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="Write a password rule once."
        line="The form shows what is missing while the user types. The server checks again. After too many wrong passwords at sign-in, it can lock the account."
        more="/user/policy"
        about="password policies"
      />
      <div class="sides show">
        <div class="form">
          <p class="title">Set your password</p>
          <div>
            <p class="label">New password</p>
            <div class="input">Autumn7</div>
          </div>
          <ul>
            <li v-for="[rule, passed] in RULES" :key="rule" :class="{ passed }">
              <i aria-hidden="true">{{ passed ? "✓" : "✗" }}</i
              >{{ rule }}<span class="visually-hidden">: {{ passed ? "yes" : "not yet" }}</span>
            </li>
          </ul>
        </div>
        <dl class="night">
          <div v-for="[when, code, message] in ANSWERS" :key="code">
            <dt>{{ when }}</dt>
            <dd>
              <code>{{ code }}</code
              >{{ message }}
            </dd>
          </div>
        </dl>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sides {
  display: grid;
  gap: 24px;
}
ul {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  font-size: 16px;
}
i {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #c21d7f;
  color: #fff;
  font-size: 13px;
  font-style: normal;
  font-weight: 800;
}
.passed i {
  background: #0a7550;
}
dl {
  display: grid;
  gap: 10px;
  margin: 0;
}
dl > div {
  display: grid;
  align-content: center;
  gap: 4px 24px;
  padding: 16px 24px;
  border-radius: 14px;
  background: var(--vp-c-bg);
}
dt {
  font-family: var(--font-display);
  font-size: 19px;
  font-weight: 740;
}
dd {
  margin: 0;
  color: var(--vp-c-text-2);
  font-size: 16px;
}
code {
  display: block;
  color: var(--pink);
  font-family: var(--vp-font-family-mono);
  font-size: 14.5px;
  font-weight: 600;
}
@media (min-width: 640px) {
  dl > div {
    grid-template-columns: 11em 1fr;
    align-items: center;
  }
}
@media (min-width: 900px) {
  .sides {
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    gap: 32px;
  }
}
</style>

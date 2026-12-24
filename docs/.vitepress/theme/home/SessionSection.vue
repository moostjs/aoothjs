<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

/** A refresh token of the laptop, used three times (the defaults: 30 seconds of grace). */
const TIMES = [
  ["first use", "a new pair of tokens", "fine"],
  ["5 s later", "the same pair again, as for a second tab", "still fine"],
  ["35 s later", "REFRESH_REUSE_DETECTED", "session over"],
];
</script>

<template>
  <section class="slant night">
    <div class="inner">
      <SectionHead
        title="See every session. End any."
        line="With sessions in Redis or your database, you can list a user’s devices and sign one out. An old refresh token used too late also ends that one session."
        more="/auth/refresh"
        about="refresh tokens"
      />
      <div class="sides show">
        <div>
          <p class="caption">One refresh token of the laptop, used three times</p>
          <ol>
            <li v-for="[when, answer, result] in TIMES" :key="when">
              <h3>{{ when }}</h3>
              <p>{{ answer }}</p>
              <b>{{ result }}</b>
            </li>
          </ol>
        </div>
        <div>
          <p class="caption">The user’s sessions after that</p>
          <ul>
            <li>
              <span><b>Phone</b>stays signed in</span><em>active</em>
            </li>
            <li class="over">
              <span><b>Laptop</b>has to sign in again</span><em>ended</em>
            </li>
          </ul>
        </div>
      </div>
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
.sides {
  display: grid;
  gap: 28px;
}
ol,
ul {
  display: grid;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
  border-radius: 14px;
  background: var(--vp-c-bg);
}
ol li {
  --tone: #5fe0b0;

  display: grid;
  gap: 2px 18px;
  padding: 14px 22px;
  box-shadow: inset 6px 0 var(--tone);
}
ol li:last-child {
  --tone: #ff8fca;
}
h3 {
  font-size: 18px;
  font-weight: 740;
}
p {
  margin: 0;
  color: var(--vp-c-text-2);
  font-size: 16px;
  overflow-wrap: anywhere;
}
.caption {
  margin-bottom: 12px;
}
ol b {
  color: var(--tone);
  font-size: 16px;
}
ul li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 24px;
}
ul span {
  color: var(--vp-c-text-2);
  font-size: 15.5px;
}
ul b {
  display: block;
  color: #fff;
  font-family: var(--font-display);
  font-size: 21px;
  font-weight: 760;
}
em {
  padding: 5px 16px;
  border-radius: 999px;
  background: #0a7550;
  color: #fff;
  font-size: 15px;
  font-style: normal;
  font-weight: 700;
}
.over em {
  background: #c21d7f;
}
.over b {
  text-decoration: line-through;
  text-decoration-color: #ff8fca;
}
@media (min-width: 640px) {
  ol li {
    grid-template-columns: 6em 1fr auto;
    align-items: center;
  }
}
@media (min-width: 960px) {
  .sides {
    grid-template-columns: minmax(0, 7fr) minmax(0, 5fr);
    gap: 40px;
  }
}
</style>

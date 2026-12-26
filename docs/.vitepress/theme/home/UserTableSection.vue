<script setup lang="ts">
import MarkedCode from "./MarkedCode.vue";
import SectionHead from "./SectionHead.vue";

const MODEL = `
‹anno|@db.table› 'users'
export interface User
  extends ‹rows|AoothArbacUserCredentials› {
  ‹anno|@arbac.attribute›
  ‹own|region: string›

  ‹own|displayName?: string›
}`;
const SHIPPED = [
  "id",
  "username",
  "password",
  "roles",
  "mfa",
  "passkeys",
  "recoveryCodes",
  "account",
  "trustedDevices",
];
</script>

<template>
  <section>
    <div class="inner split">
      <div>
        <SectionHead
          title="Your users, your own table."
          line="Accounts live in your database, with the columns you add."
          more="/guide/atscript-db"
          about="the user table"
        />
        <ul class="columns">
          <li v-for="column in SHIPPED" :key="column">{{ column }}</li>
          <li class="own">region</li>
          <li class="own">displayName</li>
        </ul>
        <p class="legend"><i></i>comes with Aooth <i class="own"></i>yours</p>
      </div>
      <div class="sheet night">
        <p class="file">user.as, an Atscript model file</p>
        <MarkedCode :code="MODEL" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.columns {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 26px 0 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
  padding: 6px 15px;
  border-radius: 9px;
  background: var(--band);
  color: var(--vp-c-brand-1);
  font-family: var(--vp-font-family-mono);
  font-size: 15px;
  font-weight: 600;
}
li.own {
  background: #c21d7f;
  color: #fff;
}
.legend {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15px;
}
.legend i {
  width: 14px;
  height: 14px;
  border-radius: 4px;
  background: color-mix(in srgb, #25afdb 45%, var(--vp-c-bg));
}
.legend i.own {
  margin-left: 14px;
  background: #c21d7f;
}
@media (min-width: 640px) {
  .landing .sheet :deep(pre code) {
    font-size: 16px;
    line-height: 1.75;
  }
}
</style>

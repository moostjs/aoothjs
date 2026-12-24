<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

const SITES = [
  ["Moost", "The TypeScript server framework", "moost-logo", "https://moost.org/"],
  [
    "Atscript",
    "Types and validation from one model file",
    "atscript-logo",
    "https://atscript.dev/",
  ],
  [
    "Atscript DB",
    "Database tables and REST from the model",
    "atscript-db-logo",
    "https://db.atscript.dev/",
  ],
  [
    "Atscript UI",
    "Forms and tables from the model",
    "atscript-ui-logo",
    "https://ui.atscript.dev/",
  ],
  [
    "Atscript Java",
    "The same models in Spring Boot",
    "atscript-java-logo",
    "https://java.atscript.dev/",
  ],
  [
    "Atscript OData",
    "Typed models for OData services",
    "atscript-odata-logo",
    "https://odata.atscript.dev/",
  ],
] as const;
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="Works well with Aooth."
        line="Need a server framework, data models, tables or forms? These projects are made to fit together."
      />
      <ul class="show">
        <li v-for="[name, text, logo, href] in SITES" :key="name">
          <img :src="`/${logo}.svg`" alt="" />
          <div>
            <h3>
              <a :href="href">{{ name }}</a>
            </h3>
            <p>{{ text }}</p>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
ul {
  display: grid;
  gap: 16px;
  padding: 0;
  list-style: none;
}
li {
  position: relative;
  display: flex;
  align-items: center;
  gap: 20px;
  margin: 0;
  padding: 20px 22px;
  border-radius: 14px;
  background: var(--vp-c-brand-soft);
  transition: background-color 0.2s;
}
li:hover {
  background: color-mix(in srgb, var(--vp-c-brand-1) 24%, transparent);
}
img {
  flex: none;
  width: 60px;
  height: 60px;
  object-fit: contain;
}
h3 {
  font-size: 20px;
  font-weight: 760;
  line-height: 1.25;
}
/* The whole card is the link. */
h3 a::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: 14px;
}
p {
  margin: 4px 0 0;
  font-size: 15.5px;
  line-height: 1.45;
}
@media (min-width: 640px) {
  ul {
    grid-template-columns: 1fr 1fr;
  }
}
@media (min-width: 1080px) {
  ul {
    grid-template-columns: repeat(3, 1fr);
  }
}
</style>

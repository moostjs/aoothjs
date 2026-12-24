<script setup lang="ts">
import StartLinks from "./StartLinks.vue";
</script>

<template>
  <section class="hero">
    <div class="paper" aria-hidden="true"></div>
    <div class="inner">
      <div class="text">
        <p class="name">Aooth</p>
        <h1>Access, down to the column.</h1>
        <p class="line">
          <span>Sign-in, sessions and permissions for Moost, the TypeScript server framework.</span>
          <span>{{ " " }}Roles decide which rows and columns each user sees.</span>
        </p>
        <StartLinks also="GitHub" href="https://github.com/moostjs/aoothjs" />
      </div>
      <div class="emblem" aria-hidden="true">
        <div class="table">
          <template v-for="row in 5" :key="row">
            <i v-for="column in 5" :key="column" :class="{ hidden: column === 4 }"></i>
          </template>
        </div>
        <!-- The padlock and the chain of the logo. -->
        <svg viewBox="27 26 237 110">
          <path
            class="lock"
            fill-rule="evenodd"
            clip-rule="evenodd"
            d="M124.332 71.4075C121.229 68.3099 117.47 66.9923 113.628 66.3812V64.6279C113.628 56.2397 110.296 48.195 104.364 42.2636C98.4329 36.3322 90.3882 33 82 33C73.6118 33 65.5671 36.3322 59.6357 42.2636C53.7043 48.195 50.3721 56.2397 50.3721 64.6279V66.3819C46.537 66.9941 42.7727 68.3029 39.6657 71.4099L39.6634 71.4122C36.3401 74.7411 35.0656 78.825 34.5144 82.9569C33.9998 86.773 33.9999 91.51 34 96.8944L34 102.5L34 102.503C33.9999 107.885 33.9999 107.973 34.5146 111.789L34.5148 111.791C35.0692 115.912 36.3328 120.001 39.6657 123.334C42.9988 126.667 47.0881 127.931 51.2071 128.489L51.2139 128.49C55.0283 129 59.7645 129 65.1519 129H98.8481C104.236 129 108.972 129 112.786 128.49L112.793 128.489C116.912 127.931 121.001 126.667 124.334 123.334C127.667 120.001 128.931 115.912 129.489 111.793L129.49 111.786C130 107.972 130 106.388 130 101.002V101V96.8961C130 91.5086 130 86.7725 129.49 82.9581L129.489 82.9512C128.931 78.8323 127.667 74.743 124.334 71.4099L124.332 71.4075ZM69.6339 52.2618C66.3542 55.5415 64.5116 59.9897 64.5116 64.6279V65.7442L65.3941 65.7442H98.6059L99.4884 65.7442V64.6279C99.4884 59.9897 97.6459 55.5415 94.3662 52.2618C91.0864 48.9821 86.6382 47.1395 82 47.1395C77.3618 47.1395 72.9136 48.9821 69.6339 52.2618ZM53.0981 80.2699C50.5443 80.6142 49.9363 81.1389 49.6679 81.4068C49.3958 81.6804 48.8689 82.2958 48.5255 84.8397C48.1562 87.6027 48.1395 91.387 48.1395 97.3721L48.5256 109.901C48.8699 112.455 49.3945 113.063 49.6625 113.332C49.9359 113.604 50.5509 114.131 53.0934 114.474C55.8566 114.844 59.6413 114.86 65.6279 114.86H98.3721C104.358 114.86 108.138 114.844 110.901 114.474C113.455 114.13 114.063 113.605 114.332 113.338C114.604 113.064 115.131 112.449 115.474 109.907C115.844 107.139 115.86 103.358 115.86 97.3721C115.86 91.3866 115.844 87.6062 115.474 84.8431C115.13 82.289 114.605 81.6807 114.338 81.4122C114.064 81.1402 113.449 80.613 110.904 80.2696C108.137 79.9003 103.484 79.8837 97.5 79.8837H86.5H65.6279C59.641 79.8837 55.8568 79.9004 53.0981 80.2699Z"
          />
          <path
            class="chain"
            fill-rule="evenodd"
            clip-rule="evenodd"
            d="M223 78H224.5C234.717 78 243 86.2827 243 96.5C243 106.717 234.717 115 224.5 115H223C217.942 124.021 210.089 129 200.012 129H224.5C242.449 129 257 114.449 257 96.5C257 78.5507 242.449 64 224.5 64H200.012C210.089 64 217.942 68.9792 223 78ZM200.012 78L186 64H184.5C166.551 64 152 78.5507 152 96.5C152 114.449 166.551 129 184.5 129H186L200.012 115H184.5C174.283 115 166 106.717 166 96.5C166 86.2827 174.283 78 184.5 78H200.012Z"
          />
          <rect class="link" x="124" y="71" width="91" height="51" rx="25.5" />
        </svg>
      </div>
    </div>
  </section>
</template>

<style scoped>
.landing .hero {
  margin-top: calc((var(--vp-nav-height) + var(--vp-layout-top-height, 0px)) * -1);
  padding-top: calc(var(--vp-nav-height) + var(--vp-layout-top-height, 0px) + 32px);
  padding-bottom: 52px;
  background: linear-gradient(var(--band), var(--vp-c-bg));
}
.paper {
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(var(--vp-c-brand-soft) 1px, transparent 1px),
    linear-gradient(90deg, var(--vp-c-brand-soft) 1px, transparent 1px);
  background-size: 64px 64px;
  opacity: 0.5;
  mask-image: linear-gradient(#000, transparent 85%);
  pointer-events: none;
}
.inner {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 32px;
  text-align: center;
}
.name {
  margin: 0 0 14px;
  color: var(--vp-c-brand-1);
  font-family: var(--font-display);
  font-stretch: 112%;
  font-size: 22px;
  font-weight: 760;
  letter-spacing: -0.01em;
}
.hero h1 {
  max-width: 11em;
  margin-inline: auto;
  font-size: clamp(34px, 9.6vw, 52px);
  font-weight: 820;
  line-height: 1.05;
  letter-spacing: -0.03em;
}
.line {
  margin: 16px 0 0;
  color: var(--vp-c-text-2);
  font-size: 20px;
  line-height: 1.5;
  text-wrap: balance;
}
.start-links {
  justify-content: center;
  margin-top: 28px;
}
/* The way in. */
.start-links :deep(a:first-child) {
  background: #0b7196;
  color: #fff;
}
.start-links :deep(a:first-child:hover) {
  background: #095d7c;
}

/* A table with one column under lock. */
.emblem {
  --width: 280px;

  position: relative;
  order: -1;
  width: var(--width);
  padding-bottom: calc(var(--width) * 0.19);
}
.emblem::before {
  content: "";
  position: absolute;
  inset: -12% -10%;
  background:
    radial-gradient(closest-side at 32% 50%, rgba(37, 175, 219, 0.5), transparent),
    radial-gradient(closest-side at 72% 62%, rgba(219, 37, 146, 0.32), transparent);
  filter: blur(18px);
}
.table {
  position: relative;
  display: grid;
  grid-template-columns: 0.7fr 1.5fr 1fr 1fr 1fr;
  gap: calc(var(--width) * 0.03);
  width: 88%;
  margin-inline: auto;
  padding: calc(var(--width) * 0.045);
  border: 1px solid var(--line);
  border-radius: calc(var(--width) * 0.04);
  background: var(--vp-c-bg);
  box-shadow: 0 30px 50px -28px rgba(6, 42, 62, 0.55);
}
.table i {
  height: calc(var(--width) * 0.045);
  border-radius: 99px;
  background: color-mix(in srgb, #25afdb 30%, var(--vp-c-bg));
}
.table i:nth-child(-n + 5) {
  background: #25afdb;
}
.table .hidden {
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, #db2592 70%, var(--vp-c-bg)) 0 3px,
    color-mix(in srgb, #db2592 22%, var(--vp-c-bg)) 3px 7px
  );
}
svg {
  position: absolute;
  bottom: 0;
  left: 9%;
  width: 82%;
  filter: drop-shadow(0 14px 18px rgba(6, 42, 62, 0.3));
}
.lock {
  fill: #25afdb;
}
.chain {
  fill: #db2592;
}
.link {
  fill: none;
  stroke: #db2592;
  stroke-width: 14;
}
@media (min-width: 560px) {
  .line span {
    display: block;
  }
}
@media (min-width: 860px) {
  .landing .hero {
    padding-top: calc(var(--vp-nav-height) + var(--vp-layout-top-height, 0px) + 60px);
    padding-bottom: 92px;
  }
  .inner {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    justify-items: start;
    text-align: left;
  }
  .hero h1 {
    margin-inline: 0;
  }
  .start-links {
    justify-content: flex-start;
  }
  .emblem {
    --width: clamp(320px, 34vw, 480px);

    order: 0;
  }
}
</style>

<script setup lang="ts">
import MarkedCode from "./MarkedCode.vue";
import SectionHead from "./SectionHead.vue";

const CLI = `
const { accessToken } = await ‹rows|authorize›({
  authorizeUrl: "https://example.com/auth/authorize",
  tokenUrl: "https://example.com/auth/token",
});`;
</script>

<template>
  <section class="slant">
    <div class="inner">
      <SectionHead
        title="Google sign-in, and sign-in for your CLI."
        line="Users can sign in with Google, GitHub or Apple. Your own CLI and apps can sign them in through your server."
      />
      <div class="sides show">
        <article>
          <h3><a href="/moost/oauth">With Google, GitHub or Apple</a></h3>
          <div class="form">
            <p class="title">Sign in</p>
            <span v-for="name in ['Google', 'GitHub', 'Apple']" :key="name" class="provider"
              >Continue with {{ name }}</span
            >
            <p class="after">Your second factor and the consents you ask for still apply.</p>
          </div>
        </article>
        <article>
          <h3><a href="/moost/authorization-server">For your own CLI and apps</a></h3>
          <div class="pair">
            <div class="sheet night">
              <p class="file">your-cli.ts</p>
              <MarkedCode :code="CLI" />
            </div>
            <div class="form consent">
              <p class="title">Authorize access</p>
              <p>
                A local application wants to sign in to your account. Authorize this only if you
                started it.
              </p>
              <div class="buttons">
                <span class="action">Deny</span><span class="button">Authorize</span>
              </div>
            </div>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sides {
  display: grid;
  gap: 32px;
}
article {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
h3 {
  font-size: 20px;
  font-weight: 760;
}
h3 a {
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, currentColor 35%, transparent);
  text-underline-offset: 5px;
}
h3 a::after {
  content: " →";
  content: " →" / "";
}
h3 a:hover {
  color: var(--vp-c-brand-1);
}
.form {
  flex: 1;
}
.provider {
  padding: 10px 16px;
  border: 1.5px solid var(--vp-c-brand-1);
  border-radius: 9px;
  color: var(--vp-c-brand-1);
  font-size: 16px;
  font-weight: 650;
  text-align: center;
}
.landing .form .after {
  margin-top: auto;
  color: var(--vp-c-text-2);
  font-size: 15px;
}
.pair {
  display: grid;
  flex: 1;
  gap: 16px;
}
.buttons {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 22px;
}
@media (min-width: 900px) {
  .sides {
    grid-template-columns: minmax(0, 4fr) minmax(0, 7fr);
  }
}
@media (min-width: 640px) {
  .landing .sheet :deep(pre code) {
    font-size: 14.5px;
  }
}
</style>

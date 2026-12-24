<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="Sign-in, ready to run."
        line="The forms and the server steps come with Aooth: password, second factor and password reset. You put them on your page."
        more="/moost/spa-components"
        about="the forms"
      />
      <ol class="show">
        <li class="form">
          <p class="title">Sign in</p>
          <div>
            <p class="label">Username</p>
            <div class="input">ana</div>
          </div>
          <div>
            <p class="label">Password</p>
            <div class="input">••••••••••••</div>
          </div>
          <div class="foot"><span class="action">Forgot password?</span></div>
          <span class="button">Sign in</span>
        </li>
        <li class="form">
          <p class="title">Verify your identity</p>
          <p>Enter the current 6-digit code from your authenticator app.</p>
          <div>
            <p class="label">Verification code</p>
            <div class="input code">492 071</div>
          </div>
          <span class="button">Verify</span>
        </li>
        <li class="done">
          <svg viewBox="0 0 48 48" aria-hidden="true"><path d="M13 25l8 8 15-18" /></svg>
          <p class="title">Signed in</p>
          <p>on to your app</p>
        </li>
      </ol>
      <p class="note">
        <a href="https://ui.atscript.dev/">Atscript UI</a> shows these forms, in the look of your
        app.
      </p>
    </div>
  </section>
</template>

<style scoped>
ol {
  display: grid;
  gap: 28px;
  margin-bottom: 0;
  padding: 0;
  list-style: none;
}
li {
  position: relative;
  margin: 0;
}
.form .button {
  margin-top: auto;
}
.foot {
  margin-top: -8px;
  text-align: right;
}
.landing .code {
  border-color: #c21d7f;
  box-shadow: 0 0 0 3px color-mix(in srgb, #db2592 24%, transparent);
  font-weight: 700;
  letter-spacing: 0.08em;
}
.done {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 28px;
  border-radius: 16px;
  background: #0b7196;
  color: #fff;
  text-align: center;
}
.done svg {
  width: 84px;
  margin-bottom: 14px;
  border-radius: 50%;
  background: #fff;
}
.done path {
  fill: none;
  stroke: #0b7196;
  stroke-width: 5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.done p {
  margin: 0;
  font-size: 16px;
}
.done .title {
  font-family: var(--font-display);
  font-size: 24px;
  font-weight: 780;
}
/* From one form to the next. */
li + li::before {
  content: "";
  position: absolute;
  bottom: 100%;
  left: 50%;
  height: 28px;
  border-left: 5px dotted #db2592;
}
.note {
  margin: 20px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15.5px;
}
.note a {
  color: var(--vp-c-brand-1);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 4px;
}
@media (min-width: 900px) {
  ol {
    grid-template-columns: 1fr 1fr 0.7fr;
    gap: 44px;
  }
  li + li::before {
    top: calc(50% - 2px);
    right: 100%;
    bottom: auto;
    left: auto;
    width: 43px;
    height: 0;
    border: 0;
    border-top: 5px dotted #db2592;
  }
}
</style>

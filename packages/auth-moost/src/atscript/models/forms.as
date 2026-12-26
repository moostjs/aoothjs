/**
 * Inline consent collection — a single dynamic `consents: string[]` field
 * attached to whichever carrier form the user is already filling out.
 * Carrier forms `extends WithInlineConsentForm` to inherit it without
 * duplication.
 *
 * Backend transport: `@wf.context.pass 'public'` ships the
 * `AuthWfConsentsState` group (set by the `prepare-consents` @Step from
 * `ConsentStore.getPendingConsents()`) to the client. The
 * `@ui.form.fn.attr 'pendingConsents'` expression below binds
 * `ctx.public?.consents?.pending` onto the `AsConsentArray` component
 * (`@atscript/vue-aooth`) which renders one checkbox per descriptor; the
 * user-submitted `string[]` carries back the SUBSET of `descriptor.id`s the
 * user ticked.
 *
 * SPA-side hide-when-empty: `AsConsentArray` self-hides when its
 * `pendingConsents` prop is empty / unset — no `@ui.form.fn.hidden` is
 * needed on the field. A carrier form whose customer hasn't configured any
 * pending consents renders WITHOUT this block.
 *
 * SECURITY (silent-drop): the server-side `processInlineConsent` helper
 * uses its OWN `ctx.consents.pending` as the authoritative whitelist; any
 * id submitted by the client outside that set is silently dropped (audit
 * invariant — see helper rationale). The client cannot forge audit rows
 * by submitting ids it was never shown.
 *
 * SECURITY (mandatory-by-message): each `ConsentDescriptor.required`
 * non-empty string IS the per-row error copy AND the form-level error the
 * server throws when a required consent is missing from the submitted set.
 * Absent / empty ⇒ optional (the `ConsentEvent.accepted` boolean lets
 * customers persist the un-ticked-optional decision for audit).
 */
@wf.context.pass 'public'
export interface WithInlineConsentForm {
    @meta.label 'Pending consents'
    @ui.form.component 'AsConsentArray'
    @ui.form.fn.attr 'pendingConsents', '(_, _d, ctx) => ctx.public?.consents?.pending'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.consents?.decidedAt !== undefined || (ctx.public?.consents?.pending?.length ?? 0) === 0'
    @ui.form.grid.colSpan '12'
    consents: string[]
}

/**
 * Default login credentials form.
 *
 * Override via `setupAuthWorkflows({ forms: { loginCredentials: MyForm } })`.
 *
 * SSO providers render out of the box: the `AsSsoProviders` component reads the
 * resolved provider list off `ctx.public.altActions.ssoProviders` (a dynamic
 * `SsoProvider[]`) and renders one button per provider. Because the server's
 * `resolveAction()` only accepts DECLARED actions, providers don't get a
 * per-id action — instead a single data-carrying `sso` action is declared
 * here, and `AsSsoProviders` sets the chosen id into `ssoProvider` before
 * invoking it (`useAtscriptWf(form).resolveAction()` sees `sso`; the workflow
 * reads `ssoProvider` from the submitted data). The whole block hides when no
 * providers are configured, so a password-only deployment renders unchanged.
 */
@meta.label 'Sign in'
@wf.context.pass 'public'
@ui.form.submit.text 'Sign in'
export interface LoginCredentialsForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Username'
    // `webauthn`: the browser offers the user's passkeys in this field's autofill.
    @ui.form.autocomplete 'username webauthn'
    @meta.required
    @expect.minLength 1
    @expect.maxLength 256
    username: string

    @ui.form.order 20
    @ui.form.type 'password'
    @meta.label 'Password'
    @ui.form.autocomplete 'current-password'
    @meta.sensitive
    @meta.required
    @expect.minLength 1
    @ui.form.action 'forgotPassword', 'Forgot password?'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.altActions?.forgotPassword'
    @wf.action.withData 'forgotPassword'
    password: string

    @ui.form.order 30
    @ui.form.action 'signup', 'Sign up'
    @ui.form.attr 'text', 'Don’t have an account?'
    @ui.form.fn.attr 'text', '(_, _d, _c, _e, t) => t("Don’t have an account?")'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.altActions?.signup'
    signup?: ui.action

    @ui.form.order 40
    @ui.form.action 'magicLink', 'Sign in with a magic link'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.altActions?.magicLink'
    magicLink?: ui.action

    // SSO providers — rendered from `ctx.public.altActions.ssoProviders` by the
    // `AsSsoProviders` one-click picker (registered on `<AsWfForm :components>`).
    // Each provider becomes a full-width button whose `text` the expression
    // builds with `t("Continue with {provider}")` (translatable, served in the
    // schema's `$i18n`); a click both selects the provider id and
    // fires the `sso` action — the component is chromeless and suppresses the
    // shell's footer action link, so there is NO separate submit button (the
    // `'Continue'` action label is inert here, kept only because the action
    // DECLARATION is what `resolveAction()` whitelists for the emit). The `sso`
    // action is DATA-CARRYING (`@wf.action.withData`), so the selected
    // `ssoProvider` rides in the submitted data and the workflow redirects to
    // that provider (same mechanism `forgotPassword` uses to carry the typed
    // username). OPTIONAL on purpose — a password login (or a hand-rolled
    // client) submits without it and must NOT be blocked; only the `sso` action
    // carries it. `AsSsoProviders` self-hides on an empty `providers` list; the
    // explicit `@ui.form.fn.hidden` keeps the field out of the grid flow too.
    // Swap the component via `setupAuthWorkflows({ forms })`.
    @ui.form.order 50
    @ui.form.component 'AsSsoProviders'
    @ui.form.fn.attr 'providers', '(_, _d, ctx, _e, t) => Array.isArray(ctx.public?.altActions?.ssoProviders) ? ctx.public.altActions.ssoProviders.map((p) => ({ id: p.id, text: t("Continue with {provider}", { provider: p.label }), icon: p.icon })) : []'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.altActions?.ssoProviders?.length ?? 0) === 0'
    @meta.label 'Or sign in with'
    @ui.form.action 'sso', 'Continue'
    @wf.action.withData 'sso'
    @ui.form.grid.colSpan '12'
    ssoProvider?: string

    // Sign-in with a passkey — there when `resolveAlternateCredentials()` turns
    // it on. `AsPasskey` asks the browser with the options, writes the browser's
    // answer (JSON text) into the field and fires the data-carrying action.
    @ui.form.order 45
    @ui.form.component 'AsPasskey'
    @ui.form.fn.attr 'request', '(_, _d, ctx) => ctx.public?.passkey'
    @ui.form.fn.attr 'autofill', '() => true'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.passkey'
    @meta.label 'Passkey'
    @ui.form.action 'passkey', 'Sign in with a passkey'
    @wf.action.withData 'passkey'
    @ui.form.grid.colSpan '12'
    passkey?: string
}

/**
 * Second factor: a passkey of the account (step `passkey-check`). The answer
 * of the browser rides in `passkey`, as on `LoginCredentialsForm`.
 */
@meta.label 'Verify your identity'
@meta.description 'Confirm with your fingerprint, face, screen lock or security key.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
@ui.form.submit.hidden
// For clients that do not know `submit.hidden`: no answer, nothing to send.
@ui.form.fn.submit.disabled '(data) => !data?.passkey'
export interface PasskeyCheckForm {
    @ui.form.order 10
    @ui.form.component 'AsPasskey'
    @ui.form.fn.attr 'request', '(_, _d, ctx) => ctx.public?.passkey'
    @meta.label 'Passkey'
    @ui.form.action 'passkey', 'Use a passkey'
    @wf.action.withData 'passkey'
    @ui.form.grid.colSpan '12'
    passkey?: string

    @ui.form.order 20
    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfa?.methodCount ?? 0) < 2'
    useDifferentMethod?: ui.action

    @ui.form.order 25
    @ui.form.action 'useRecoveryCode', 'Use a recovery code'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.recoveryCodes?.available'
    useRecoveryCode?: ui.action

    @ui.form.order 30
    @ui.form.type 'checkbox'
    @meta.label 'Remember this device'
    @meta.default 'false'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.trust?.optIn || !!ctx.public?.newPasswordRequired'
    rememberDevice: boolean
}

/**
 * MFA code form. Shared by TOTP, email-OTP, and SMS-OTP branches — the
 * leading `transportHint` paragraph reads `mfa.method` + `pincode.sentTo`
 * (masked recipient) out of the workflow context so the operator knows
 * which factor the workflow is currently verifying. The hint requires
 * `installDynamicResolver()` from `@atscript/ui-fns` on the consumer
 * side; without it `@ui.form.fn.value` stays inert and the paragraph
 * renders empty.
 */
@meta.label 'Verify your identity'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify'
export interface MfaCodeForm {
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.mfa?.method === "totp" ? t("Enter the current 6-digit code from your authenticator app.") : ctx.public?.pincode?.notSent ? t("No new code was sent, because one was requested recently. An earlier code does not work here: wait a little, then request a new one.") : ctx.public?.pincode?.sentTo ? t("Code sent to {recipient}.", { recipient: ctx.public.pincode.sentTo }) : t("Enter your verification code.")'
    transportHint?: ui.paragraph

    @ui.form.type 'text'
    @meta.label 'Verification code'
    @ui.form.autocomplete 'one-time-code'
    @ui.form.fn.attr 'maxlength', '(_, _d, ctx) => ctx.public?.pincode?.codeLength'
    @meta.required
    @expect.minLength 4
    @expect.maxLength 12
    @expect.pattern '^[0-9]+$'
    code: string

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfa?.methodCount ?? 0) < 2'
    useDifferentMethod?: ui.action

    @ui.form.action 'useRecoveryCode', 'Use a recovery code'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.recoveryCodes?.available'
    useRecoveryCode?: ui.action

    @ui.form.type 'checkbox'
    @meta.label 'Remember this device'
    @meta.default 'false'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.trust?.optIn || !!ctx.public?.newPasswordRequired'
    rememberDevice: boolean
}

/**
 * Email identifier form — used for password recovery initiation.
 *
 * Pre-fill: login's `forgotPassword` redirects to the recover page with
 * `?username=<typed>`, which the page passes on the trigger path. The first
 * pause echoes it as `ctx.public.defaults.email`, and the email field's
 * `@ui.form.fn.value` starts with it when it is an email address (the field
 * stays editable).
 *
 * The description holds for every recovery delivery mode (a one-time code by
 * default, a magic link, or the user's choice of the two).
 */
@meta.label 'Forgot your password?'
@meta.description 'Enter your account email and we will send you instructions to reset your password.'
@wf.context.pass 'public'
export interface EmailIdentifierForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Email'
    @ui.form.autocomplete 'email'
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.defaults?.email'
    @meta.required
    email: string.email

    @ui.form.order 20
    @ui.form.action 'backToLogin', 'Back to sign in'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    backToLogin?: ui.action
}

/**
 * Self-signup identifier form — the entry pause of `auth/signup/flow`.
 *
 * No password here: the flow is verify-first, so the user proves email
 * ownership via OTP BEFORE the account is created, and the password is set
 * afterwards on the shared `SetPasswordForm` (so no plaintext password is ever
 * held in workflow state across the OTP wait).
 *
 * The email becomes the username; with `collectUsername: true` in
 * `resolveSignupPolicy` the pause shows `SignupUsernameForm` instead. For
 * richer profile capture, override this form via
 * `setupAuthWorkflows({ forms: { signup: MyForm } })` and read the extra fields
 * in a `signup-form` / `signup-extra-step` override.
 */
@meta.label 'Create your account'
@meta.description 'Enter your email to get started — we will send you a verification code.'
@wf.context.pass 'public'
export interface SignupForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Email'
    @ui.form.autocomplete 'email'
    @meta.required
    email: string.email

    // Primary cross-link to sign-in: signup is typically the INITIAL flow, so
    // existing users click this to reach the login flow.
    @ui.form.order 20
    @ui.form.action 'backToLogin', 'Sign in'
    @ui.form.attr 'text', 'Already have an account?'
    @ui.form.fn.attr 'text', '(_, _d, _c, _e, t) => t("Already have an account?")'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    backToLogin?: ui.action
}

/**
 * `SignupForm` with a username of the user's own — shown in its place when
 * `resolveSignupPolicy` returns `collectUsername: true`.
 */
@meta.label 'Create your account'
@meta.description 'Enter your email and pick a username — we will send you a verification code.'
@wf.context.pass 'public'
export interface SignupUsernameForm extends SignupForm {
    @ui.form.order 15
    @ui.form.type 'text'
    @meta.label 'Username'
    @ui.form.autocomplete 'username'
    @meta.required
    @expect.maxLength 256
    username: string
}

/**
 * Set new password form.
 *
 * The `@ui.form.validate` rules below run in the browser; the workflow step
 * repeats each one on the server: cross-field equality
 * (`confirmPassword === newPassword`) and the minimum length — the configured
 * `PP_MIN_LENGTH` password policy's (`ctx.public.password.policies`), else 8.
 *
 * `@wf.context.pass 'public'` whitelists the `AuthWfPasswordUiState`
 * group on `ctx.password` so the prior preparePasswordRules /
 * createPasswordForm / setPassword steps can ship the transferable
 * password-policy rules (`UserService.getTransferablePolicies()`), the
 * structured `changeReason` discriminator, and the `heading` / `intro`
 * copy to the client. Without this annotation the key is stripped by
 * `extractPassContext` before reaching the client.
 *
 * Phase 7 — `passwordRules: ui.paragraph` is a phantom display field bound to
 * the `AsPasswordRules` component (`@atscript/vue-aooth`); the
 * `@ui.form.fn.attr 'policies'` expression reads `ctx.public?.password?.policies`
 * (the transferable list seeded by the workflow's `prepare-password-rules`
 * @Step) and the `@ui.form.fn.attr 'password'` expression reads
 * `data.newPassword` so the rule-fulfillment readout updates live on every
 * keystroke. `WithInlineConsentForm` continues to supply the inline-consent
 * `consents: string[]` block via `AsConsentArray` (Phase 5).
 *
 * `ctx.password.changeReason` is the structured discriminator
 * (`'initial' | 'expired'`) set by `LoginWorkflow.credentials` when the
 * forced-change branch fires. Downstream consumers consume it for
 * analytics or per-tenant copy overrides; the bundled UX defaults come from
 * `ctx.password.heading` + `ctx.password.intro` (set by each workflow's
 * `create-password-form` / `set-password` step before the pause). The form's
 * `@ui.form.fn.title` / `@ui.form.fn.description` annotations below render
 * those ctx values directly, so the SPA gets context-aware copy out of the box.
 *
 * No alt-actions — the SetPasswordForm submit is mandatory; a user who
 * wants to abandon the flow closes / refreshes the page (the wf state token
 * expires per the engine's TTL).
 */
@ui.form.fn.title '(_, ctx, t) => ctx.public?.password?.heading || t("Set your password")'
@wf.context.pass 'public'
export interface SetPasswordForm extends WithInlineConsentForm {
    /**
     * Phantom intro paragraph — pairs with the form's dynamic
     * `@ui.form.fn.title` to render context-aware copy. There is no
     * top-level `@ui.form.fn.description` annotation in atscript-ui
     * (`fn.description` is a per-field annotation), so the intro stays as
     * a phantom field while the heading uses the proper type-level dynamic
     * title. The field is hidden when `ctx.password.intro` is unset so
     * a default "Set your password" pause renders without an empty paragraph.
     */
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.password?.intro || ""'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.password?.intro'
    intro: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'password'
    @meta.label 'New password'
    @ui.form.autocomplete 'new-password'
    @meta.sensitive
    @meta.required
    @ui.form.validate '(v, _d, ctx, _e, t) => { const p = (ctx?.public?.password?.policies || []).find((r) => r.code === "PP_MIN_LENGTH"); const min = typeof p?.params?.min === "number" ? p.params.min : 8; return !v || v.length >= min || p?.errorMessage || t("Password must be at least {min} characters long", { min }) }'
    newPassword: string

    @ui.form.order 20
    @ui.form.type 'password'
    @meta.label 'Confirm password'
    @ui.form.autocomplete 'new-password'
    @meta.sensitive
    @meta.required
    @ui.form.validate '(v, data, ctx, _e, t) => v === data.newPassword || ctx?.public?.messages?.PASSWORDS_DO_NOT_MATCH || t("Passwords must match")'
    confirmPassword: string

    /**
     * Phantom display field — `ui.paragraph` carries no submission value;
     * it exists purely so `AsPasswordRules` (registered on the SPA via
     * `<AsWfForm :components>`) renders one row per `ctx.password.policies`
     * descriptor between the confirm-password input and the action buttons.
     *
     * The `policies` attr reads from workflow context (seeded by the
     * `prepare-password-rules` @Step via
     * `UserService.getTransferablePolicies()`); the `password` attr reads
     * from the live form-data so each row's `data-passed` flag re-evaluates
     * on every keystroke. The `(_, data) => data.newPassword` shape is
     * load-bearing — a regression that froze the `password` attr at first
     * render (e.g. `() => data.newPassword`) would silently lie about
     * policy fulfillment after the user starts typing.
     */
    @ui.form.order 25
    @meta.label 'Password requirements'
    @ui.form.component 'AsPasswordRules'
    @ui.form.fn.attr 'policies', '(_, _d, ctx) => ctx.public?.password?.policies'
    @ui.form.fn.attr 'password', '(_, data) => data.newPassword'
    @ui.form.grid.colSpan '12'
    passwordRules: ui.paragraph
}

/**
 * Invite form — used by an admin to send an invite magic link.
 *
 * Bundled shape is intentionally minimal: email + roles. Admins who want to
 * collect richer data per invitee replace this form via
 * `AuthWorkflowOpts.forms.invite` (a form that `extends InviteForm`); the
 * extra fields reach `prepareUser({ form })`, `inferAdminRoles({ form })` and
 * `duplicateInviteCheck({ form })` (see `AuthWorkflow.prepareUser`).
 *
 * `@wf.context.pass 'public'` whitelists the workflow `ctx.admin` group so the
 * `inviteAdminInviteForm` step can pass the role-picker options (via
 * `ctx.admin.availableRoles`) into the client form when `opts.getAvailableRoles`
 * is wired.
 *
 * No cancel alt-action: an admin who wants to back out navigates away from
 * the page (the wf state token expires per the engine's TTL).
 *
 * `resend` is a data-carrying action that is never rendered: an admin UI fires
 * it with the pending invitee's `email` (`{ action: "resend", formData:
 * { email } }`) to re-send that invite as it is — a fresh link, its roles and
 * extras kept (`duplicateInviteCheck` → `'resend'`). `roles` is optional so
 * that submit needs nothing else; an invite without roles submits none.
 */
@meta.label 'Send an invitation'
@meta.description 'Enter the recipient email address and pick the roles to grant on acceptance. They will receive a magic link to set their password.'
@wf.context.pass 'public'
export interface InviteForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Email'
    @ui.form.autocomplete 'email'
    @meta.required
    email: string.email

    @ui.form.order 20
    @ui.form.type 'multiselect'
    @ui.form.fn.hidden '(_, _data, context) => context.public?.admin?.availableRoles?.length === 0'
    @ui.form.fn.options '(_, _data, context) => Array.isArray(context.public?.admin?.availableRoles) ? context.public.admin.availableRoles.map(r => ({ key: r, label: r })) : []'
    @meta.label 'Roles'
    roles?: string[]

    @wf.action.withData 'resend'
    @ui.form.fn.hidden '() => true'
    resend?: ui.action
}

/**
 * Username pick. Invite accept, when `AuthWorkflowOpts.inviteUsername` is
 * `'choose'`: before the password step; the invited email stays the
 * correspondence address. Self-signup with `collectUsername: true`: only when
 * the name from `SignupUsernameForm` was taken before the account was created.
 */
@meta.label 'Choose your username'
@meta.description 'You will use it to sign in.'
@ui.form.submit.text 'Continue'
export interface InviteChooseUsernameForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Username'
    @ui.form.autocomplete 'username'
    @meta.required
    @expect.minLength 1
    @expect.maxLength 256
    username: string
}

/**
 * Select an enrolled MFA method (Phase 4 `select2fa` step).
 *
 * The workflow renders this only when the user has >1 enrolled methods after
 * `opts.mfaTransports` filtering. `methodName` is the `MfaMethod.name`
 * (e.g. `"totp"`, `"email"`, `"sms"`); the workflow itself validates that the
 * supplied value is in the user's enrolled set. The dropdown options are
 * built from `ctx.public.mfa.enrolledMethods` (a `MfaSummary[]` populated by
 * `prepareMfaOptions`) so the user only sees factors they actually have.
 */
@meta.label 'Choose a verification method'
@meta.description 'Pick how you would like to verify your identity.'
@wf.context.pass 'public'
export interface Select2faForm {
    // sms/email options append the masked destination ("Email (ma•••@x.com)")
    // so picking a method doubles as informed consent for the code dispatch —
    // the user sees WHERE the code goes before it is sent (totp `masked` is
    // always the empty string, so authenticator entries render bare).
    @ui.form.order 10
    @ui.form.type 'radio'
    @ui.form.fn.options '(_, _d, ctx, _e, t) => Array.isArray(ctx.public?.mfa?.enrolledMethods) ? ctx.public.mfa.enrolledMethods.map(m => { const method = m.kind === "totp" ? t("TOTP (Authenticator app)") : m.kind === "email" ? t("Email") : m.kind === "sms" ? t("SMS") : m.kind === "passkey" ? t("Passkey") : m.kind; return { key: m.methodName, label: m.masked && (m.kind === "email" || m.kind === "sms") ? t("{method} ({recipient})", { method, recipient: m.masked }) : method }; }) : []'
    @meta.label 'MFA method'
    @meta.required
    methodName: string

    @ui.form.type 'checkbox'
    @meta.label 'Save as default'
    @meta.default 'false'
    saveAsDefault: boolean

    @ui.form.action 'useRecoveryCode', 'Use a recovery code'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.recoveryCodes?.available'
    useRecoveryCode?: ui.action
}

/**
 * Generic 6-digit pincode form — used by both login and recovery OTP flows.
 *
 * `rememberDevice` is rendered only when `opts.deviceTrust && opts.deviceTrustOptIn`.
 *
 * The leading `transportHint` paragraph reads `mfa.method` + `pincode.sentTo`
 * (the masked recipient set by the pincode-send step) out of the workflow
 * context so the operator can see which factor the workflow is currently
 * verifying. Requires `installDynamicResolver()` from `@atscript/ui-fns`
 * on the consumer side; without it `@ui.form.fn.value` stays inert and
 * the paragraph renders empty.
 *
 * **Resend cooldown contract.** `ctx.public.pincode.resendAllowedAt` is a wall-clock
 * timestamp (`Date.now() + pincodeResendTimeoutMs`) after which the server
 * will accept a `resend` action click. It rides the `@wf.context.pass
 * 'pincode'` whitelist AND is mirrored onto the rendered resend element via
 * `@ui.form.fn.attr 'available-at'` — customers can subscribe a custom
 * action component via `<AsWfForm :components>` and drive a progress bar /
 * countdown / disabled state straight off the DOM attribute (no need to
 * re-derive the value from ctx). Server-side cooldown violations surface as
 * a `formMessage` banner — never an inline `code` field error — so the user
 * isn't told their (unsubmitted) code is wrong.
 */
@meta.label 'Enter the verification code'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify'
export interface PincodeForm {
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.mfa?.method === "totp" ? t("Enter the current 6-digit code from your authenticator app.") : ctx.public?.pincode?.notSent ? t("No new code was sent, because one was requested recently. An earlier code does not work here: wait a little, then request a new one.") : ctx.public?.pincode?.sentTo ? t("Code sent to {recipient}.", { recipient: ctx.public.pincode.sentTo }) : t("Enter your verification code.")'
    transportHint?: ui.paragraph

    @ui.form.type 'text'
    @meta.label 'Verification code'
    @ui.form.autocomplete 'one-time-code'
    @ui.form.fn.attr 'maxlength', '(_, _d, ctx) => ctx.public?.pincode?.codeLength'
    @meta.required
    @expect.minLength 4
    @expect.maxLength 12
    @expect.pattern '^[0-9]+$'
    code: string

    @ui.form.type 'checkbox'
    @meta.label 'Remember this device'
    @meta.default 'false'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.trust?.optIn || !!ctx.public?.newPasswordRequired'
    rememberDevice: boolean

    @ui.form.action 'resend', 'Resend code'
    @ui.form.fn.attr 'available-at', '(_, _d, ctx) => ctx.public?.pincode?.resendAllowedAt'
    resend?: ui.action

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfa?.methodCount ?? 0) < 2'
    useDifferentMethod?: ui.action

    @ui.form.action 'useRecoveryCode', 'Use a recovery code'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.recoveryCodes?.available'
    useRecoveryCode?: ui.action

    @ui.form.action 'useDifferentTransport', 'Use a different transport'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.otp?.transportCount ?? 0) < 2'
    useDifferentTransport?: ui.action
}

/**
 * Email-only form for the `ask/email` enrollment step.
 */
@meta.label 'Add your email address'
@meta.description 'We need a verified email to send security notifications and verification codes.'
@wf.context.pass 'public'
export interface AskEmailForm extends WithInlineConsentForm {
    /**
     * Phantom disclosure paragraph staged by `resolveOtpDisclosure(ctx,
     * 'email')` onto `ctx.channel.otpDisclosure`. Renders adjacent to the
     * email input so the user reads the TCPA / PECR / CASL / GDPR-safe
     * implied-consent copy BEFORE submitting the address. Hidden when the
     * resolver returns an empty string so an override that wants to drop
     * the disclosure (e.g. an enterprise tenant collecting explicit consent
     * elsewhere) renders without an empty paragraph slot.
     */
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.channel?.otpDisclosure || ""'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.channel?.otpDisclosure'
    disclosure: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Email'
    @ui.form.autocomplete 'email'
    @meta.required
    email: string.email
}

/**
 * Phone-only form for the `ask/phone` enrollment step. Free-form text —
 * E.164 normalization happens server-side.
 */
@meta.label 'Add your phone number'
@meta.description 'We need a verified phone to send security notifications and verification codes. Include your country code (for example +1 555 555 0100).'
@wf.context.pass 'public'
export interface AskPhoneForm extends WithInlineConsentForm {
    /** SMS-branch counterpart of `AskEmailForm.disclosure` — see that field. */
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.channel?.otpDisclosure || ""'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.channel?.otpDisclosure'
    disclosure: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Phone number'
    @ui.form.autocomplete 'tel'
    @meta.required
    phone: string
}

/**
 * Forced MFA enrollment — method picker for `mfa-enroll-required`. Options
 * come from `ctx.public?.mfaEnroll?.availableTransports` so only consumer-enabled
 * transports appear.
 */
@meta.label 'Set up two-factor authentication'
@meta.description 'Pick a method to receive your verification codes.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface EnrollPickMethodForm {
    @ui.form.order 10
    @ui.form.type 'radio'
    @ui.form.fn.options '(_, _d, ctx, _e, t) => Array.isArray(ctx.public?.mfaEnroll?.availableTransports) ? ctx.public.mfaEnroll.availableTransports.map(k => ({ key: k, label: k === "totp" ? t("Authenticator app (TOTP)") : k === "sms" ? t("SMS") : k === "email" ? t("Email") : k === "passkey" ? t("Passkey") : k })) : []'
    @meta.label 'Choose a verification method'
    @meta.required
    method: string

    // Login/invite opt-in only: a user who chose to defer MFA backs out here.
    @ui.form.action 'skip', 'Skip for now'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.mode !== "optional"'
    skip?: ui.action

    // Manage-MFA only: the user opened this on purpose, so "Skip" makes no
    // sense — a `cancel` action is declared instead (host-rendered, see below).
    // Built-in cancel hidden but kept whitelisted so a host can fire it — see
    // auth-moost CLAUDE.md "Manage-MFA host cancel" (consumer renders its own).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/**
 * Forced MFA enrollment — address collection for sms/email. TOTP skips this
 * form (secret is provisioned server-side).
 *
 * `skip` is hidden unless `mfaEnroll.mode === 'optional'` (`'required'` mode
 * forbids backing out mid-flow). `useDifferentMethod` is hidden when the
 * consumer has only one transport configured (nothing to switch to).
 */
@ui.form.fn.title '(_, ctx, t) => ctx.public?.mfaEnroll?.method === "sms" ? t("Add your phone number") : t("Add your email")'
@meta.description 'We will send you a one-time code to confirm.'
@wf.context.pass 'public'
@ui.form.submit.text 'Send code'
export interface EnrollAddressForm {
    @ui.form.order 10
    @ui.form.type 'text'
    // Transport-aware label: this single field collects either a phone number
    // (sms) or an email (email), so the label reads the chosen transport off
    // `ctx.public.mfaEnroll.method`. `@meta.label 'Address'` is the static
    // fallback when `@atscript/ui-fns` is absent (the fn key overrides it when
    // present — fn wins over static, else static is the fallback).
    @meta.label 'Address'
    @ui.form.fn.label '(_, _d, ctx, _e, t) => ctx.public?.mfaEnroll?.method === "sms" ? t("Phone number") : ctx.public?.mfaEnroll?.method === "email" ? t("Email address") : t("Address")'
    @meta.required
    // Client-side format hint — email branch must look like an email; the SMS
    // branch stays free-form (server-side E.164 normalization). The robust
    // check is server-side in the `enroll-address` step regardless of client.
    @ui.form.validate '(v, _d, ctx, _e, t) => ctx.public?.mfaEnroll?.method !== "email" || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) || t("Enter a valid email address")'
    address: string

    @ui.form.action 'skip', 'Skip for now'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.mode !== "optional"'
    skip?: ui.action

    // Built-in cancel hidden but kept whitelisted so a host can fire it — see
    // auth-moost CLAUDE.md "Manage-MFA host cancel" (consumer renders its own).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfaEnroll?.availableTransports?.length ?? 0) < 2 || ctx.public?.mfaEnroll?.mode === "manage"'
    useDifferentMethod?: ui.action
}

/**
 * MFA enrollment — confirm code, shared by all three transports.
 *
 * **TOTP branch.** The scannable QR + manual base32 secret are shown on the
 * PRECEDING `enroll-totp-qr` step ({@link EnrollTotpQrForm}), so this form only
 * collects the 6-digit code the authenticator generates — `transportHint`
 * reminds the user to enter it.
 *
 * **SMS / email branch.** Single `transportHint` paragraph shows the masked
 * recipient.
 */
@meta.label 'Confirm your verification code'
@wf.context.pass 'public'
@ui.form.submit.text 'Confirm'
export interface EnrollConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.mfaEnroll?.method === "totp" ? t("Enter the 6-digit code from your authenticator app.") : ctx.public?.pincode?.notSent ? t("No new code was sent, because one was requested recently. An earlier code does not work here: wait a little, then request a new one.") : ctx.public?.pincode?.sentTo ? t("Code sent to {recipient}. Enter it below to confirm.", { recipient: ctx.public.pincode.sentTo }) : t("Enter the code to confirm enrollment.")'
    transportHint?: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Code'
    @ui.form.autocomplete 'one-time-code'
    @meta.required
    @expect.minLength 4
    @expect.maxLength 12
    @expect.pattern '^[0-9]+$'
    code: string

    @ui.form.action 'resend', 'Resend code'
    @ui.form.fn.attr 'available-at', '(_, _d, ctx) => ctx.public?.pincode?.resendAllowedAt'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.method === "totp"'
    resend?: ui.action

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfaEnroll?.availableTransports?.length ?? 0) < 2 || ctx.public?.mfaEnroll?.mode === "manage"'
    useDifferentMethod?: ui.action

    // Built-in cancel hidden but kept whitelisted so a host can fire it — see
    // auth-moost CLAUDE.md "Manage-MFA host cancel" (consumer renders its own).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action

    @ui.form.action 'skip', 'Skip for now'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.mode !== "optional"'
    skip?: ui.action
}

/**
 * MFA enrollment — TOTP QR step. Shown on its OWN pause (the `enroll-totp-qr`
 * step) BETWEEN method-pick and code-entry, so the user scans first and types
 * the code on the next screen — instead of QR + input crowded on one form.
 *
 * `ctx.public.mfaEnroll.uri` carries the `otpauth://` URI (provisioned
 * server-side). The `qrCode` field renders it as a scannable image via the
 * `AsQrCode` component (`@atscript/vue-aooth`); `AsQrCode` also extracts the
 * base32 secret from the URI and shows it for manual entry (its `manualSecret`
 * prop defaults on), so users whose app lacks a scanner can still set up.
 */
@meta.label 'Scan this QR code'
@meta.description 'Open your authenticator app and scan the code (or enter the key manually), then continue to enter the code it shows.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface EnrollTotpQrForm {
    @ui.form.order 5
    @meta.label ''
    @ui.form.component 'AsQrCode'
    @ui.form.fn.attr 'size', '() => 180'
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.mfaEnroll?.uri || ""'
    qrCode: ui.paragraph

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfaEnroll?.availableTransports?.length ?? 0) < 2 || ctx.public?.mfaEnroll?.mode === "manage"'
    useDifferentMethod?: ui.action

    // Built-in cancel hidden but kept whitelisted so a host can fire it — see
    // auth-moost CLAUDE.md "Manage-MFA host cancel" (consumer renders its own).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action

    @ui.form.action 'skip', 'Skip for now'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.mode !== "optional"'
    skip?: ui.action
}

/**
 * Add a passkey (step `enroll-passkey`). `AsPasskey` has the browser make one
 * and sends its answer in `passkey`; `name` tells the user's passkeys apart in
 * the list (empty: the server names it).
 */
@meta.label 'Add a passkey'
@meta.description 'Sign in with your fingerprint, face, screen lock or security key.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
@ui.form.submit.hidden
// For clients that do not know `submit.hidden`: no answer, nothing to send.
@ui.form.fn.submit.disabled '(data) => !data?.passkey'
export interface EnrollPasskeyForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Name'
    @ui.form.placeholder 'For example: my laptop'
    @expect.maxLength 64
    name?: string

    @ui.form.order 20
    @ui.form.component 'AsPasskey'
    @ui.form.fn.attr 'request', '(_, _d, ctx) => ctx.public?.passkey'
    @meta.label 'Passkey'
    @ui.form.action 'passkey', 'Create a passkey'
    @wf.action.withData 'passkey'
    @ui.form.grid.colSpan '12'
    passkey?: string

    @ui.form.order 30
    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfaEnroll?.availableTransports?.length ?? 0) < 2 || ctx.public?.mfaEnroll?.mode === "manage"'
    useDifferentMethod?: ui.action

    // Built-in cancel hidden but kept whitelisted so a host can fire it — see
    // auth-moost CLAUDE.md "Manage-MFA host cancel" (consumer renders its own).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action

    @ui.form.order 40
    @ui.form.action 'skip', 'Skip for now'
    @ui.form.fn.hidden '(_, _d, ctx) => ctx.public?.mfaEnroll?.mode !== "optional"'
    skip?: ui.action
}

/** The offer to add a passkey after a sign-in (step `offer-passkey`, see `resolvePasskeyOffer`). */
@meta.label 'Sign in faster next time'
@meta.description 'With a passkey you sign in with your fingerprint, face or screen lock instead of your password.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
@ui.form.submit.hidden
// For clients that do not know `submit.hidden`: no answer, nothing to send.
@ui.form.fn.submit.disabled '(data) => !data?.passkey'
export interface OfferPasskeyForm {
    @ui.form.order 10
    @ui.form.component 'AsPasskey'
    @ui.form.fn.attr 'request', '(_, _d, ctx) => ctx.public?.passkey'
    @meta.label 'Passkey'
    @ui.form.action 'passkey', 'Create a passkey'
    @wf.action.withData 'passkey'
    @ui.form.grid.colSpan '12'
    passkey?: string

    @ui.form.order 20
    @ui.form.action 'skip', 'Not now'
    skip?: ui.action
}

/**
 * Manage-MFA menu — the authenticated user's hub for the standalone
 * `auth/add-mfa/flow` once they have ≥1 confirmed factor (shown after the
 * step-up challenge). A single radio whose value encodes both action and
 * target (`add:totp` / `replace:email` / `remove:sms`):
 * - **Add** options come from `ctx.public.manage.candidates` (un-enrolled).
 * - **Change / Remove** options come from `ctx.public.mfa.enrolledMethods`,
 *   with any transport in `ctx.public.manage.locked` omitted (a handle-bound
 *   factor the consumer forbids changing here — `lockedNote` explains why).
 * - **Remove** options are also omitted when `ctx.public.manage.removeBlocked`
 *   — the last confirmed factor under a `required` policy can never be
 *   removed, so offering the operation would dead-end on a guard error
 *   (`requiredNote` explains; Change stays available).
 * - An account may have several **passkeys**: each has its own Remove
 *   (`remove:passkey:<id>`, from `ctx.public.manage.passkeys`), none a Change.
 * - **Recovery codes** (`recovery-codes`): a new list, with the number of unused
 *   ones from `ctx.public.manage.recoveryCodes`; absent when they are off.
 *
 * A zero-MFA user never sees this form — the flow routes straight to the
 * enrol picker (first-time opt-in).
 */
@meta.label 'Manage two-factor authentication'
@meta.description 'Add, change, or remove a verification method.'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface ManageMfaForm {
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx, _e, t) => (ctx.public?.manage?.locked?.length ?? 0) > 0 ? t("Some methods are also used to sign in and can’t be changed here.") : ""'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.manage?.locked?.length ?? 0) === 0'
    lockedNote: ui.paragraph

    @ui.form.order 6
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.manage?.removeBlocked ? t("Two-factor authentication is required for your account, so your last method can be changed but not removed.") : ""'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.manage?.removeBlocked'
    requiredNote: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'radio'
    @ui.form.fn.options '(_, _d, ctx, _e, t) => { const lbl = (k) => k === "totp" ? t("authenticator app") : k === "sms" ? t("SMS") : k === "email" ? t("email") : k === "passkey" ? t("passkey") : k; const locked = ctx.public?.manage?.locked ?? []; const out = []; for (const k of (ctx.public?.manage?.candidates ?? [])) out.push({ key: "add:" + k, label: t("Add {method}", { method: lbl(k) }) }); for (const m of (ctx.public?.mfa?.enrolledMethods ?? [])) { if (m.kind === "passkey" || locked.includes(m.kind)) continue; const method = lbl(m.kind); out.push({ key: "replace:" + m.kind, label: m.masked ? t("Change {method} ({recipient})", { method, recipient: m.masked }) : t("Change {method}", { method }) }); if (!ctx.public?.manage?.removeBlocked) out.push({ key: "remove:" + m.kind, label: t("Remove {method}", { method }) }); } if (!ctx.public?.manage?.removeBlocked && !locked.includes("passkey")) for (const p of (ctx.public?.manage?.passkeys ?? [])) out.push({ key: "remove:passkey:" + p.id, label: t("Remove passkey {name}", { name: p.name }) }); const left = ctx.public?.manage?.recoveryCodes; if (left !== undefined) out.push({ key: "recovery-codes", label: left ? t("Make new recovery codes ({count} left)", { count: left }) : t("Make recovery codes") }); return out; }'
    @meta.label 'What would you like to do?'
    @meta.required
    operation: string

    // Hidden built-in cancel — host renders its own and fires `cancel` on
    // abandon (so the durable wf-state row is cleaned, not left to expire).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/**
 * Base of the forms that only ask to go on: a click on their submit button IS
 * the answer. The form sends `confirmed` by itself, so the server can tell the
 * click from a request that carries other data (a page that resumes a saved run
 * sends its `input` as the answer to whatever form is open). A form of your own
 * for such a step extends the bundled one, or has this field.
 */
export interface ConfirmForm {
    @ui.form.fn.hidden '() => true'
    @meta.default 'yes'
    confirmed: 'yes'
}

/** A recovery code in place of the second factor (step `recovery-code-check`). */
@meta.label 'Use a recovery code'
@meta.description 'Enter one of the codes that you saved when you set up two-factor authentication. Each code works once.'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify'
export interface RecoveryCodeForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Recovery code'
    @ui.form.autocomplete 'off'
    @meta.required
    @expect.minLength 1
    @expect.maxLength 64
    code: string

    @ui.form.order 20
    @ui.form.action 'useDifferentMethod', 'Use a different method'
    useDifferentMethod?: ui.action
}

/**
 * The new recovery codes, shown once (step `save-recovery-codes`). They count
 * from the click on, so a closed page leaves the account as it was. `AsCopy`
 * shows them one below the other and copies them.
 */
@meta.label 'Save your recovery codes'
@meta.description 'If you lose your second factor, you can sign in with one of these codes. Each works once. Print them or keep them in a password manager: they are not shown again.'
@wf.context.pass 'public'
@ui.form.submit.text 'I have saved them'
export interface SaveRecoveryCodesForm extends ConfirmForm {
    @ui.form.order 1
    @meta.label 'Recovery codes'
    @ui.form.component 'AsCopy'
    @ui.form.fn.attr 'multiline', '() => true'
    @ui.form.fn.value '(_, _d, ctx) => (ctx.public?.recoveryCodes?.list ?? []).join("\n")'
    @ui.form.grid.colSpan '12'
    codes: ui.paragraph

    // Hidden built-in cancel — host renders its own and fires `cancel` on
    // abandon (so the durable wf-state row is cleaned, not left to expire).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/** Said at a sign-in with a recovery code when few are left (step `recovery-codes-left`). */
@meta.label 'You used a recovery code'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface RecoveryCodesLeftForm extends ConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.recoveryCodes?.left ? t("Unused recovery codes: {count}. If you have lost your second factor, set up a new one now, in your security settings. That takes one more code.", { count: ctx.public.recoveryCodes.left }) : t("That was your last recovery code. If you still have your second factor, make new codes in your security settings. If you have lost it, ask for help before you sign out.")'
    notice: ui.paragraph
}

/**
 * Manage-MFA — confirm removing a factor. Shows only the explanatory
 * paragraph; the primary submit ('Remove') performs the removal, 'Cancel'
 * backs out. `manage-menu` has already bound the target transport on
 * `ctx.addMfa.target`; the description reads it back for the user.
 */
@meta.label 'Remove this method?'
@wf.context.pass 'public'
@ui.form.submit.text 'Remove'
export interface RemoveMfaConfirmForm extends ConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => { const k = ctx.public?.mfaEnroll?.method; return k === "totp" ? t("Remove your authenticator app as a two-factor method? You can set it up again later.") : k === "sms" ? t("Remove SMS codes as a two-factor method? You can set it up again later.") : k === "email" ? t("Remove email codes as a two-factor method? You can set it up again later.") : k === "passkey" ? t("Remove the passkey {name}? You can no longer sign in with it.", { name: ctx.public?.manage?.removingPasskey ?? "" }) : t("Remove this method as a two-factor method? You can set it up again later."); }'
    notice: ui.paragraph

    // Hidden built-in cancel — host renders its own and fires `cancel` on
    // abandon (so the durable wf-state row is cleaned, not left to expire).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/**
 * Manage-MFA password re-auth — the step-up of a user without a factor to ask
 * for (`ctx.addMfa.stepUpMode === "password"`): none yet, or only of kinds the
 * policy no longer allows. A single current-password field; a wrong one counts
 * towards the lockout; 'Cancel' backs out. See `AuthWorkflow.managePasswordReauth`.
 */
@meta.label 'Confirm your password'
@meta.description 'Re-enter your account password to manage your two-factor methods.'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify'
export interface PasswordReauthForm {
    @ui.form.order 10
    @ui.form.type 'password'
    @meta.label 'Password'
    @ui.form.autocomplete 'current-password'
    @meta.sensitive
    @meta.required
    @expect.minLength 1
    password: string

    // Hidden built-in cancel — host renders its own and fires `cancel` on
    // abandon (so the durable wf-state row is cleaned, not left to expire).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/**
 * Manage-MFA step-up consent — the `manage-stepup-confirm` pause shown BEFORE
 * the step-up pincode dispatch, so opening the manage dialog never emails /
 * texts the user as a side effect (a user who opened it by mistake closes it
 * with zero codes consumed). Fieldless apart from the notice: the primary
 * submit ('Continue') consents and the SAME engine pass mints + sends the
 * code; `useDifferentMethod` re-opens the factor picker (`select-2fa`, whose
 * masked-destination options make the pick itself the consent); the hidden
 * `cancel` aborts with nothing dispatched. Not rendered for TOTP step-up
 * (nothing to send) or when `resolveStepUpConfirmBeforeSend` opts out.
 */
@meta.label 'Verify your identity'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface StepUpConfirmForm extends ConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => { const kind = ctx.public?.mfa?.method; const m = (ctx.public?.mfa?.enrolledMethods ?? []).find(e => e.kind === kind); return m && m.masked ? t("To continue, we will send a verification code to {recipient}.", { recipient: m.masked }) : kind === "sms" ? t("To continue, we will send a verification code to your phone.") : t("To continue, we will send a verification code to your email."); }'
    notice: ui.paragraph

    @ui.form.action 'useDifferentMethod', 'Use a different method'
    @ui.form.fn.hidden '(_, _d, ctx) => (ctx.public?.mfa?.methodCount ?? 0) < 2'
    useDifferentMethod?: ui.action

    @ui.form.action 'useRecoveryCode', 'Use a recovery code'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.recoveryCodes?.available'
    useRecoveryCode?: ui.action

    // Hidden built-in cancel — host renders its own and fires `cancel` on
    // abandon (so the durable wf-state row is cleaned, not left to expire).
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.fn.hidden '() => true'
    cancel?: ui.action
}

/**
 * Standalone consent-bump prompt. Fires for returning users with pending
 * consents (set by `prepare-consents` from `ConsentStore.getPendingConsents`)
 * who did NOT pass through any onboarding carrier form (`AskEmailForm` /
 * `AskPhoneForm` / `SetPasswordForm`) on this login — those carrier forms
 * collect consents inline via `WithInlineConsentForm`'s inherited
 * `AsConsentArray` field. The bump-prompt only renders the same inherited
 * consent block (no additional fields).
 */
@meta.label 'Updated terms and policies'
@meta.description 'Please review and accept the updated terms to continue.'
@wf.context.pass 'public'
export interface TermsBumpForm extends WithInlineConsentForm {
}

/**
 * Concurrency-limit kick prompt. No visible field by design — just the explanatory
 * paragraph plus the primary submit ('Login'): submitting logs out the user's
 * other sessions and continues the login. No alt-action and no in-form cancel;
 * the user backs out by navigating away (the wf state token expires per the
 * engine's TTL).
 */
@meta.label 'Session limit reached'
@meta.description 'You are already signed in elsewhere. Other sessions will be logged out if you proceed to log in.'
@ui.form.submit.text 'Login'
export interface ConcurrencyLimitForm extends ConfirmForm {
}

/**
 * Identifier form of the login flow's `magicLink` alt-action
 * (`forms.magicLinkRequest`): an email or username. The link goes to an inbox
 * the account proved; the answer is the same whether or not an account
 * matches.
 */
@meta.label 'Sign in with a magic link'
@meta.description 'Enter your account email or username and we will send you a one-time sign-in link.'
export interface MagicLinkRequestForm {
    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Email or username'
    @ui.form.autocomplete 'username'
    @meta.required
    identifier: string
}

/**
 * Landing step of a clicked magic link (`forms.magicLinkConfirm`): "Continue
 * as a•••@example.com". Opening the link only renders this form — the link is
 * used up when it is submitted — so a mail scanner that opens links does not
 * spend it, and the masked account shows which account the link is for.
 */
@meta.label 'Continue with your link'
@wf.context.pass 'public'
@ui.form.submit.text 'Continue'
export interface MagicLinkConfirmForm extends ConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.magicLink?.account ? t("Continue as {account}.", { account: ctx.public.magicLink.account }) : t("Continue with the link from your email.")'
    notice: ui.paragraph
}

/**
 * Recovery delivery-mode picker (`forms.recoveryModeSelect`) — rendered after
 * the identifier when `resolveRecoveryDeliveryMode()` returns `'choice'`, for
 * known and unknown identifiers alike. `magicLink` sends a single-use link,
 * `otp` a one-time code.
 */
@meta.label 'Choose how to verify'
@meta.description 'Pick how you would like to recover access.'
export interface RecoveryModeSelectForm {
    @ui.form.order 10
    @ui.form.type 'radio'
    @ui.form.options 'Magic link', 'magicLink'
    @ui.form.options 'One-time code', 'otp'
    @meta.label 'Recovery method'
    mode: 'magicLink' | 'otp'

}

/**
 * Authenticated "change my password" form — surfaced by the
 * change-password.flow `change-password-form` step to a SIGNED-IN user.
 *
 * Standalone (no `extends WithInlineConsentForm`) — a self-service password
 * change carries no consent capture, unlike `SetPasswordForm`. The leading
 * `currentPassword` field is the PRIMARY protection for this flow
 * (re-authentication per OWASP ASVS 6.2.3) — `UserService.changePassword`
 * verifies it before applying policy + history checks server-side.
 *
 * Reuses the same `ctx.public.password.{heading,intro,policies}` surface as
 * `SetPasswordForm`, so the live `AsPasswordRules` renderer and dynamic copy
 * work identically. Heading/intro are staged by `change-password-form`.
 */
@ui.form.fn.title '(_, ctx, t) => ctx.public?.password?.heading || t("Change your password")'
@ui.form.submit.text 'Change password'
@wf.context.pass 'public'
export interface ChangePasswordForm {
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx) => ctx.public?.password?.intro || ""'
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.password?.intro'
    @ui.form.grid.colSpan '12'
    intro: ui.paragraph

    @ui.form.order 8
    @ui.form.type 'password'
    @meta.label 'Current password'
    @ui.form.autocomplete 'current-password'
    @meta.sensitive
    @meta.required
    currentPassword: string

    @ui.form.order 10
    @ui.form.type 'password'
    @meta.label 'New password'
    @ui.form.autocomplete 'new-password'
    @meta.sensitive
    @meta.required
    @ui.form.validate '(v, _d, ctx, _e, t) => { const p = (ctx?.public?.password?.policies || []).find((r) => r.code === "PP_MIN_LENGTH"); const min = typeof p?.params?.min === "number" ? p.params.min : 8; return !v || v.length >= min || p?.errorMessage || t("Password must be at least {min} characters long", { min }) }'
    newPassword: string

    @ui.form.order 20
    @ui.form.type 'password'
    @meta.label 'Confirm new password'
    @ui.form.autocomplete 'new-password'
    @meta.sensitive
    @meta.required
    @ui.form.validate '(v, data, ctx, _e, t) => v === data.newPassword || ctx?.public?.messages?.PASSWORDS_DO_NOT_MATCH || t("Passwords must match")'
    confirmPassword: string

    @ui.form.order 25
    @meta.label 'Password requirements'
    @ui.form.component 'AsPasswordRules'
    @ui.form.fn.attr 'policies', '(_, _d, ctx) => ctx.public?.password?.policies'
    @ui.form.fn.attr 'password', '(_, data) => data.newPassword'
    @ui.form.grid.colSpan '12'
    passwordRules: ui.paragraph
}

/**
 * Prove control of an EXISTING local account before a federated identity is
 * attached to it — the interactive completion of `FederatedLoginService`'s
 * `needs-link` outcome (a verified provider profile whose email matches an
 * existing account under the default `require-interactive-link` policy). The
 * PASSWORD variant: the matched account has a real password, so the user
 * re-enters it to prove ownership.
 *
 * The `prove-control` @Step binds the username to the matched account
 * server-side (the user never types it) and verifies via `UserService.login`,
 * so this form collects only the password. `intro` renders the masked account
 * hint off `ctx.public.proveControl.hint` ("…account for a***@x.com…") — a
 * deliberate, BOUNDED account-existence disclosure (surfacing the candidate is
 * the whole point of `needs-link`). A wrong password re-pauses with a generic
 * inline error; the `cancel` action abandons the link (no account created, no
 * session issued, generic terminal).
 *
 * Override via `setupAuthWorkflows({ forms: { proveControl: MyForm } })`.
 */
@meta.label 'Confirm your identity'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify and link'
export interface ProveControlForm {
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.proveControl?.hint ? t("An account for {account} already exists. Enter its password to link this sign-in method.", { account: ctx.public.proveControl.hint }) : t("Enter your existing account password to link this sign-in method.")'
    intro: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'password'
    @meta.label 'Password'
    @ui.form.autocomplete 'current-password'
    @meta.sensitive
    @meta.required
    @expect.minLength 1
    password: string

    @ui.form.order 20
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    cancel?: ui.action
}

/**
 * OTP FALLBACK of the `needs-link` completion — used when the matched account
 * is passwordless (`password.isInitial`), so there is no password to re-enter.
 * The `prove-control` @Step mints a one-time code and delivers it to the
 * account's OWN confirmed email/SMS channel (NEVER the provider-supplied
 * address — that would be circular, since the attacker controls the provider
 * account), then this form collects the code. `intro` shows the masked
 * delivery target off `ctx.public.proveControl.sentTo`.
 *
 * Override via `setupAuthWorkflows({ forms: { proveControlOtp: MyForm } })`.
 */
@meta.label 'Confirm your identity'
@wf.context.pass 'public'
@ui.form.submit.text 'Verify and link'
export interface ProveControlOtpForm {
    @ui.form.order 5
    @ui.form.fn.value '(_, _d, ctx, _e, t) => ctx.public?.proveControl?.notSent ? t("No new code was sent, because one was requested recently. An earlier code does not work here: wait a little, then request a new one.") : ctx.public?.proveControl?.sentTo ? t("We sent a verification code to {recipient}. Enter it to link this sign-in method to your existing account.", { recipient: ctx.public.proveControl.sentTo }) : t("Enter the verification code to link this sign-in method to your existing account.")'
    intro: ui.paragraph

    @ui.form.order 10
    @ui.form.type 'text'
    @meta.label 'Verification code'
    @ui.form.autocomplete 'one-time-code'
    @meta.required
    @expect.minLength 4
    @expect.maxLength 12
    @expect.pattern '^[0-9]+$'
    code: string

    // Resend the OTP proof code to the SAME own channel — mirrors PincodeForm's
    // resend. `available-at` binds the server-armed cooldown so the renderer can
    // disable / count down the button; the `prove-control` @Step also gates it
    // server-side (a too-soon resend re-pauses with a "Please wait Ns" message).
    @ui.form.order 15
    @ui.form.action 'resend', 'Resend code'
    @ui.form.fn.attr 'available-at', '(_, _d, ctx) => ctx.public?.proveControl?.resendAllowedAt'
    resend?: ui.action

    @ui.form.order 20
    @ui.form.action 'cancel', 'Cancel'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    cancel?: ui.action
}

/**
 * Authorization-server consent prompt (AUTH-SERVER.md §4.4 / §6). Rendered by
 * the `authz-consent` @Step once the human is authenticated, BEFORE
 * `mint-authz-code` mints the authorization code — so a logged-in (or silently
 * SSO-re-authenticated) browser cannot be walked into delivering a code to a
 * client it never approved. Fieldless apart from the explanatory paragraph; the
 * primary submit ('Authorize') records consent and proceeds to the mint, the
 * 'Deny' action 302s the client back with `error=access_denied`. The requesting
 * client + scope + validated redirect host ride the `@wf.context.pass 'public'`
 * `ctx.public.authz` whitelist (display-only — the handle / approval gate stay
 * server-side); on a silent (consent-only) run the acting identity rides the
 * same whitelist (`signedInAs`) and renders as a "Signed in as …" line so the
 * user can catch a wrong-account grant. `clientName` is REGISTRANT-SUPPLIED text (a DCR client names
 * itself), so the copy pairs it with the validated redirect host — where the
 * code is actually delivered, which a self-chosen name can't fake (a client
 * known by its document: with the host of that, and the other one after it) — and the
 * `ui.paragraph` renderer emits a TEXT node (never markup/links), so a
 * malicious name can't become a clickable phish.
 */
@meta.label 'Authorize access'
@wf.context.pass 'public'
@ui.form.submit.text 'Authorize'
export interface AuthorizeConsentForm extends ConfirmForm {
    @ui.form.order 1
    @ui.form.fn.value '(_, _d, ctx, _e, t) => { const a = ctx.public?.authz; const host = a?.clientHost || a?.redirectHost; const who = a?.clientName && host ? t("“{client}” ({host}) wants to sign in to your account.", { client: a.clientName, host }) : a?.clientName ? t("“{client}” wants to sign in to your account.", { client: a.clientName }) : t("A local application wants to sign in to your account."); const sc = a?.scope ? " " + t("It is requesting access to: {scope}.", { scope: a.scope }) : ""; const local = /^(localhost|127[.]0[.]0[.]1|[[]::1])(:|$)/.test(a?.redirectHost || ""); const to = host === a?.redirectHost ? "" : " " + (local ? t("The access goes to a program on this computer ({host}).", { host: a.redirectHost }) : t("The access goes to {host}.", { host: a.redirectHost })); return who + to + sc + " " + t("Authorize this only if you started it."); }'
    notice: ui.paragraph

    @ui.form.order 2
    @ui.form.fn.hidden '(_, _d, ctx) => !ctx.public?.authz?.signedInAs'
    @ui.form.fn.value '(_, _d, ctx, _e, t) => t("Signed in as {account}.", { account: ctx.public?.authz?.signedInAs || "" })'
    signedIn: ui.paragraph

    @ui.form.order 10
    @ui.form.action 'deny', 'Deny'
    @ui.form.attr 'align', 'center'
    @ui.form.pushDown
    deny?: ui.action
}

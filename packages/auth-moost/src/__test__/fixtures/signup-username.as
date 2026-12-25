// An app's own signup form with a username field, which the workflow step requires.
@meta.label 'Join us'
@wf.context.pass 'public'
export interface OwnSignupForm {
    @meta.required
    email: string.email

    username?: string
}

// An app's own signup form with an optional field that the bundled forms have as a required list.
@meta.label 'Join us'
@wf.context.pass 'public'
export interface AgreeSignupForm {
    @meta.required
    email: string.email

    consents?: boolean
}

// An app's own consent form without the field that says that the user clicked.
@meta.label 'Allow?'
export interface OwnConsentForm {
    note?: string
}

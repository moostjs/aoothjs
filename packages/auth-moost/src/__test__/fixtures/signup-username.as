// An app's own signup form with a username field, which the workflow step requires.
@meta.label 'Join us'
@wf.context.pass 'public'
export interface OwnSignupForm {
    @meta.required
    email: string.email

    username?: string
}

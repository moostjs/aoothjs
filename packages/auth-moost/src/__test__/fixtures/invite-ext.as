import { InviteForm } from '../../atscript/models/forms'

// An app's extended admin invite form (extra field reaches the invite hooks).
@wf.context.pass 'public'
export interface ExtendedInviteForm extends InviteForm {
    displayName?: string
}

// Invites people without an email address: `email` carries the username.
@wf.context.pass 'public'
export interface UsernameInviteForm {
    @meta.required
    @expect.pattern '^[a-z0-9._-]{3,32}$'
    email: string

    @wf.action.withData 'resend'
    @ui.form.fn.hidden '() => true'
    resend?: ui.action
}

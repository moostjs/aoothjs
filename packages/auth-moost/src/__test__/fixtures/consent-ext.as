import { AuthorizeConsentForm } from '../../atscript/models/forms'

// An app's consent form with choices of its own (they reach `resolveAuthzGrant()`).
@wf.context.pass 'public'
export interface ConsentWithChoice extends AuthorizeConsentForm {
    access: 'read' | 'write'

    @expect.maxLength 20
    shops: string[]
}

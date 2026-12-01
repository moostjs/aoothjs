import { Task } from './task'

// Managed dict-style view over tasks (value-help posture: id + label columns),
// served read-only by the ARBAC readable controller in task-dict.controller.ts.
@db.view 'taskDict'
@db.view.for Task
@db.http.path '/task-dict'
export interface TaskDict {
    @meta.id
    id: Task.id

    tenantId: Task.tenantId

    title: Task.title

    status: Task.status
}

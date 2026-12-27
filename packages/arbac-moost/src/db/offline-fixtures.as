// Rows that may lie on the device of the user who has read them.
@db.table 'offline_orders'
@db.http.offline
export interface OfflineOrder {
    @meta.id
    id: number
    region: string
}

@db.table 'offline_salaries'
export interface OfflineSalary {
    @meta.id
    id: number
    amount: number
}

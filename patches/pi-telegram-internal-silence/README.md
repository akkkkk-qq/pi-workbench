# Superseded experiment

Do not apply this patch. Its unparameterized `claim()` can be consumed by the wrong activity and
its old rollback deletes the target tree. The maintained replacement is
`patches/pi-runtime-control/`, which binds authority to an exact message object and patches both
Pi admission and Telegram output boundaries.

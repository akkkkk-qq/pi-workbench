-- Local P0 migration source. Apply only to a separately approved, isolated D1 database.
-- It creates no Cloudflare resource and contains no account, route, bucket, credential, or secret value.
PRAGMA foreign_keys = ON;

CREATE TABLE gateway_operations (
  operation_id       TEXT PRIMARY KEY CHECK(length(operation_id) BETWEEN 16 AND 100),
  client_id          TEXT NOT NULL CHECK(length(client_id) BETWEEN 1 AND 200),
  mailbox            TEXT NOT NULL CHECK(length(mailbox) BETWEEN 3 AND 2000),
  kind               TEXT NOT NULL CHECK(kind IN ('claim','lease','ack','quarantine')),
  payload_hash       TEXT NOT NULL CHECK(length(payload_hash) = 64),
  state              TEXT NOT NULL CHECK(state IN ('pending','committed','rejected')),
  result_code        TEXT NOT NULL CHECK(result_code IN ('unknown','ok','empty','not_found','forbidden','expired','conflict','quarantined')),
  gateway_id         TEXT,
  lease_generation   INTEGER CHECK(lease_generation IS NULL OR lease_generation >= 0),
  result_json        TEXT CHECK(result_json IS NULL OR (length(result_json) <= 1000 AND json_valid(result_json))),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX gateway_operations_client_idx ON gateway_operations(client_id, created_at, operation_id);

CREATE TABLE inbound_messages (
  gateway_id                    TEXT PRIMARY KEY CHECK(length(gateway_id) = 32),
  mailbox                       TEXT NOT NULL CHECK(length(mailbox) BETWEEN 3 AND 2000),
  envelope_recipient            TEXT NOT NULL CHECK(envelope_recipient = mailbox),
  cloud_idempotency_key         TEXT NOT NULL UNIQUE CHECK(length(cloud_idempotency_key) = 64),
  provider_event_id             TEXT CHECK(provider_event_id IS NULL OR length(provider_event_id) <= 500),
  r2_key                        TEXT NOT NULL UNIQUE CHECK(length(r2_key) BETWEEN 1 AND 1000),
  raw_sha256                    TEXT NOT NULL CHECK(length(raw_sha256) = 64),
  raw_size                      INTEGER NOT NULL CHECK(raw_size BETWEEN 1 AND 26214400),
  received_at                   TEXT NOT NULL,
  status                        TEXT NOT NULL CHECK(status IN ('available','claimed','acked','quarantined')),
  available_at                  TEXT NOT NULL,
  claimed_by                    TEXT,
  claim_token_hash              TEXT CHECK(claim_token_hash IS NULL OR length(claim_token_hash) = 64),
  claim_operation_id            TEXT,
  last_operation_id             TEXT,
  lease_generation              INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0),
  lease_started_at              TEXT,
  lease_until                   TEXT,
  claim_count                   INTEGER NOT NULL DEFAULT 0 CHECK(claim_count >= 0),
  normalized_message_id         TEXT CHECK(normalized_message_id IS NULL OR length(normalized_message_id) BETWEEN 1 AND 2000),
  local_json_sha256             TEXT CHECK(local_json_sha256 IS NULL OR length(local_json_sha256) = 64),
  local_mail_id                 TEXT CHECK(local_mail_id IS NULL OR length(local_mail_id) = 64),
  acked_at                      TEXT,
  quarantine_code               TEXT CHECK(quarantine_code IS NULL OR length(quarantine_code) BETWEEN 1 AND 100),
  quarantine_detail_redacted    TEXT CHECK(quarantine_detail_redacted IS NULL OR length(quarantine_detail_redacted) <= 500),
  created_at                    TEXT NOT NULL,
  updated_at                    TEXT NOT NULL,
  CHECK (
    (status = 'available' AND claimed_by IS NULL AND claim_token_hash IS NULL AND claim_operation_id IS NULL
      AND lease_started_at IS NULL AND lease_until IS NULL AND normalized_message_id IS NULL AND local_json_sha256 IS NULL
      AND local_mail_id IS NULL AND acked_at IS NULL AND quarantine_code IS NULL)
    OR
    (status = 'claimed' AND claimed_by IS NOT NULL AND claim_token_hash IS NOT NULL AND claim_operation_id IS NOT NULL
      AND lease_generation > 0 AND lease_started_at IS NOT NULL AND lease_until IS NOT NULL AND acked_at IS NULL AND quarantine_code IS NULL)
    OR
    (status = 'acked' AND claimed_by IS NOT NULL AND claim_token_hash IS NOT NULL AND claim_operation_id IS NOT NULL
      AND lease_generation > 0 AND normalized_message_id IS NOT NULL AND local_json_sha256 IS NOT NULL AND local_mail_id IS NOT NULL
      AND acked_at IS NOT NULL AND quarantine_code IS NULL)
    OR
    (status = 'quarantined' AND quarantine_code IS NOT NULL AND acked_at IS NULL)
  )
);
CREATE INDEX inbound_available_idx ON inbound_messages(mailbox,status,available_at,received_at,gateway_id);
CREATE INDEX inbound_lease_idx ON inbound_messages(status,lease_until);
CREATE UNIQUE INDEX inbound_claim_token_idx ON inbound_messages(claim_token_hash) WHERE claim_token_hash IS NOT NULL;
CREATE UNIQUE INDEX inbound_claim_operation_idx ON inbound_messages(claim_operation_id) WHERE claim_operation_id IS NOT NULL;
CREATE UNIQUE INDEX inbound_last_operation_idx ON inbound_messages(last_operation_id) WHERE last_operation_id IS NOT NULL;
CREATE UNIQUE INDEX inbound_normalized_identity_idx ON inbound_messages(mailbox,normalized_message_id) WHERE normalized_message_id IS NOT NULL;

CREATE TABLE gateway_clients (
  client_id             TEXT PRIMARY KEY CHECK(length(client_id) BETWEEN 1 AND 200),
  credential_hash       TEXT NOT NULL CHECK(length(credential_hash) = 64),
  credential_version    TEXT NOT NULL CHECK(length(credential_version) BETWEEN 1 AND 40),
  mailbox_scope         TEXT NOT NULL CHECK(length(mailbox_scope) BETWEEN 3 AND 2000),
  scopes                TEXT NOT NULL CHECK(json_valid(scopes) AND json_type(scopes) = 'array'),
  enabled               INTEGER NOT NULL CHECK(enabled IN (0,1)),
  not_before            TEXT,
  expires_at            TEXT,
  created_at            TEXT NOT NULL,
  rotated_from          TEXT REFERENCES gateway_clients(client_id),
  CHECK(expires_at IS NULL OR not_before IS NULL OR expires_at > not_before)
);

CREATE TABLE inbound_events (
  event_id            TEXT PRIMARY KEY CHECK(length(event_id) = 32),
  gateway_id          TEXT NOT NULL REFERENCES inbound_messages(gateway_id),
  operation_id        TEXT REFERENCES gateway_operations(operation_id),
  kind                TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 100),
  actor               TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 200),
  lease_generation    INTEGER CHECK(lease_generation IS NULL OR lease_generation >= 0),
  detail_redacted     TEXT CHECK(detail_redacted IS NULL OR length(detail_redacted) <= 1000),
  created_at          TEXT NOT NULL
);
CREATE INDEX inbound_events_gateway_idx ON inbound_events(gateway_id,created_at,event_id);
CREATE UNIQUE INDEX inbound_events_operation_idx ON inbound_events(operation_id) WHERE operation_id IS NOT NULL;

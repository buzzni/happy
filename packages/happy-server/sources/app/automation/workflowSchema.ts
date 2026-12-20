// Installed explicitly by isolated Postgres tests only. Never part of boot or migrations.
export const workflowSchema = `
CREATE TABLE wf_asset (
  id text PRIMARY KEY, account text NOT NULL, org text NOT NULL, latest integer NOT NULL
);
CREATE TABLE wf_version (
  asset text REFERENCES wf_asset, version integer NOT NULL, definition text NOT NULL,
  PRIMARY KEY(asset, version)
);
CREATE TABLE wf_binding (
  id text PRIMARY KEY, asset text NOT NULL, version integer NOT NULL,
  machine text NOT NULL, source text NOT NULL, destination text NOT NULL, config text NOT NULL,
  active boolean NOT NULL DEFAULT false, position bigint, due bigint,
  ticket text, expires bigint, boundary bigint,
  FOREIGN KEY(asset, version) REFERENCES wf_version
);
CREATE TABLE wf_item (
  binding text REFERENCES wf_binding, item text NOT NULL,
  route text CHECK (route IN ('ask','bug','summary','skip')),
  question_id text, question_expires bigint,
  done boolean NOT NULL DEFAULT false, PRIMARY KEY(binding,item)
);

-- Kept separate from the existing per-automation slot, which does not own a repository issue.
CREATE TABLE wf_guard (
  destination text NOT NULL, kind text NOT NULL, source text NOT NULL, identity text NOT NULL,
  binding text NOT NULL, item text NOT NULL,
  PRIMARY KEY(destination,kind,source,identity), FOREIGN KEY(binding,item) REFERENCES wf_item
);
CREATE TABLE wf_effect (
  request text PRIMARY KEY, binding text NOT NULL, item text NOT NULL, step text NOT NULL,
  subject text NOT NULL, result text, UNIQUE(binding,item,step),
  FOREIGN KEY(binding,item) REFERENCES wf_item
);
CREATE TABLE wf_approval (
  id text PRIMARY KEY, binding text NOT NULL, item text NOT NULL, head text NOT NULL,
  expires bigint NOT NULL, state text NOT NULL DEFAULT 'pending',
  UNIQUE(binding,item), FOREIGN KEY(binding,item) REFERENCES wf_item
);
CREATE TABLE wf_share (
  id text PRIMARY KEY, asset text NOT NULL, version integer NOT NULL, recipient text,
  rules jsonb NOT NULL, ended boolean NOT NULL DEFAULT false,
  FOREIGN KEY(asset,version) REFERENCES wf_version
);
CREATE TABLE wf_copy (
  share text REFERENCES wf_share, account text NOT NULL, org text NOT NULL,
  asset text UNIQUE NOT NULL REFERENCES wf_asset, received integer NOT NULL, applied integer NOT NULL,
  PRIMARY KEY(share,account,org)
);
`

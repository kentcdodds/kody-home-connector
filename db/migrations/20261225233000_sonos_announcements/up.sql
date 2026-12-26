CREATE TABLE sonos_libraries (connector_id TEXT PRIMARY KEY, manifest TEXT NOT NULL);
CREATE TABLE sonos_recordings (connector_id TEXT NOT NULL, id TEXT NOT NULL, audio TEXT NOT NULL, PRIMARY KEY(connector_id,id));

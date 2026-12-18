import { ConfluenceConnector } from "./confluence";
import { FilesystemConnector } from "./filesystem";
import { SharePointConnector } from "./sharepoint";
import type { Connector, ConnectorKind } from "./types";

const connectors: Record<ConnectorKind, Connector> = {
  filesystem: new FilesystemConnector(),
  confluence: new ConfluenceConnector(),
  sharepoint: new SharePointConnector(),
};

export function getConnector(kind: string): Connector {
  const c = connectors[kind as ConnectorKind];
  if (!c) throw new Error(`no document connector for kind "${kind}"`);
  return c;
}

export function setConnectorForTests(kind: ConnectorKind, connector: Connector): void {
  connectors[kind] = connector;
}

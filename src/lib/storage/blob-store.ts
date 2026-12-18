/**
 * Blob storage for original files. The database stores only a URI.
 *   local → file system (LOCAL_BLOB_DIR), uri "local://<key>"
 *   azure → Azure Blob Storage with managed identity, uri "https://..."
 * Keys are content-addressed per tenant: <org>/<sha256>, so uploading the same
 * bytes twice stores them once.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";
import { getConfig } from "@/lib/config";

export interface BlobStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<string>;
  get(uri: string): Promise<Uint8Array>;
  delete(uri: string): Promise<void>;
}

const SAFE_KEY = /^[a-zA-Z0-9/_.-]+$/;

export class LocalBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    if (!SAFE_KEY.test(key) || key.includes("..")) throw new Error("invalid blob key");
    return path.join(this.root, key);
  }

  async put(key: string, bytes: Uint8Array): Promise<string> {
    const file = this.pathFor(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    return `local://${key}`;
  }

  async get(uri: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(this.pathFor(uri.replace(/^local:\/\//, ""))));
  }

  async delete(uri: string): Promise<void> {
    await rm(this.pathFor(uri.replace(/^local:\/\//, "")), { force: true });
  }
}

export class AzureBlobStore implements BlobStore {
  private readonly service: BlobServiceClient;

  constructor(
    accountUrl: string,
    private readonly container: string,
  ) {
    this.service = new BlobServiceClient(accountUrl, new DefaultAzureCredential());
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    if (!SAFE_KEY.test(key)) throw new Error("invalid blob key");
    const blob = this.service.getContainerClient(this.container).getBlockBlobClient(key);
    await blob.uploadData(bytes, { blobHTTPHeaders: { blobContentType: contentType } });
    return blob.url;
  }

  private blobFor(uri: string) {
    const name = new URL(uri).pathname.split("/").slice(2).join("/");
    return this.service.getContainerClient(this.container).getBlockBlobClient(decodeURIComponent(name));
  }

  async get(uri: string): Promise<Uint8Array> {
    return new Uint8Array(await this.blobFor(uri).downloadToBuffer());
  }

  async delete(uri: string): Promise<void> {
    await this.blobFor(uri).deleteIfExists();
  }
}

let store: BlobStore | undefined;

export function getBlobStore(): BlobStore {
  if (store) return store;
  const c = getConfig();
  store =
    c.STORAGE_DRIVER === "azure"
      ? new AzureBlobStore(c.AZURE_STORAGE_ACCOUNT_URL!, c.AZURE_STORAGE_CONTAINER)
      : new LocalBlobStore(path.resolve(c.LOCAL_BLOB_DIR));
  return store;
}

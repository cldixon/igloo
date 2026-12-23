import { defaultProvider } from "@aws-sdk/credential-provider-node";
import type { Connection } from "./connections.ts";

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Temporary credentials are fetched again shortly before this. */
  expiration?: Date;
}

/** Called when a credential is needed, not when it is found, so roles can refresh. */
export type CredentialProvider = () => Promise<Credentials>;

/** Finds the credential for a connection. Using it is ObjectStore's business alone. */
export interface CredentialSource {
  /** Rejects when there is none; it must never fall back to another connection's. */
  forConnection(connection: Connection): Promise<CredentialProvider>;
}

/**
 * For later, when owners connect buckets on a shared instance: credentials
 * kept encrypted (see `sealer` in @igloo/platform), written once and never
 * shown again. Not implemented yet.
 */
export interface EncryptedCredentialStore extends CredentialSource {
  save(connectionId: string, credentials: Credentials): Promise<void>;
  remove(connectionId: string): Promise<void>;
}

/** Fixed keys by connection id. */
export function staticCredentials(byConnectionId: Record<string, Credentials>): CredentialSource {
  const known = new Map(Object.entries(byConnectionId));
  return {
    async forConnection(connection) {
      const credentials = known.get(connection.id);
      if (!credentials) throw new Error(`No credentials for connection "${connection.id}"`);
      return async () => credentials;
    },
  };
}

/**
 * The AWS default chain: environment, shared config, container and instance
 * roles. It is the server's own identity, so only use it where the server and
 * the bucket have the same owner.
 */
export function defaultCredentials(): CredentialSource {
  const provider = defaultProvider();
  return { forConnection: async () => () => provider() };
}

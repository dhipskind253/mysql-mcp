import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { z } from "zod";

export interface AwsConfig {
  awsAccountId: string;
  secretName: string;
  awsRegion: string;
}

export const SecretSchema = z.preprocess(
  (raw) => {
    // Accept `dbname` (the AWS RDS-credentials template name) as an alias for `database`.
    if (raw && typeof raw === "object") {
      const r = raw as Record<string, unknown>;
      if (!("database" in r) && "dbname" in r) {
        return { ...r, database: r.dbname };
      }
    }
    return raw;
  },
  z.object({
    host: z.string().min(1),
    port: z.coerce.number().int().positive().default(3306),
    database: z.string().min(1),
    username: z.string().min(1),
    password: z.string().min(1),
  }),
);

export type DbSecret = z.infer<typeof SecretSchema>;

function buildSecretArn(cfg: AwsConfig): string {
  return `arn:aws:secretsmanager:${cfg.awsRegion}:${cfg.awsAccountId}:secret:${cfg.secretName}`;
}

export async function fetchSecret(cfg: AwsConfig): Promise<DbSecret> {
  const client = new SecretsManagerClient({ region: cfg.awsRegion });
  const arn = buildSecretArn(cfg);

  const result = await client.send(
    new GetSecretValueCommand({ SecretId: arn }),
  );

  if (!result.SecretString) {
    throw new Error(
      `[AWS_SECRET_INVALID] Secret "${cfg.secretName}" has no SecretString value (binary secrets are not supported).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.SecretString);
  } catch {
    throw new Error(
      `[AWS_SECRET_INVALID] Secret "${cfg.secretName}" is not valid JSON. Expected fields: host, port, database, username, password.`,
    );
  }

  const validated = SecretSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(
      `[AWS_SECRET_INVALID] Secret "${cfg.secretName}" is missing or has invalid fields. ${issues}`,
    );
  }

  return validated.data;
}

export function formatAwsError(err: unknown, cfg: AwsConfig): string {
  const e = err as
    | { name?: string; Code?: string; message?: string }
    | undefined;
  const name = e?.name ?? e?.Code ?? "";
  const msg = e?.message ?? String(err);

  const isExpired =
    name === "ExpiredTokenException" ||
    name === "ExpiredToken" ||
    /token.*expired|expired.*token|sso session.*expired/i.test(msg);

  const isMissingCreds =
    name === "CredentialsProviderError" ||
    /could not load credentials|unable to load credentials|no credentials/i.test(
      msg,
    );

  if (isExpired || isMissingCreds) {
    return [
      "[AWS_AUTH_REQUIRED]",
      isExpired
        ? "AWS SSO session is expired."
        : "No AWS credentials available.",
      "Run `aws sso login` (or your team's SSO command) in any terminal,",
      "then call the `refresh_secret` tool to retry — no MCP restart needed.",
    ].join(" ");
  }

  if (
    name === "AccessDeniedException" ||
    /access denied|not authorized/i.test(msg)
  ) {
    return `[AWS_ACCESS_DENIED] Cannot read secret "${cfg.secretName}". Check IAM permissions. ${msg}`;
  }

  if (name === "ResourceNotFoundException" || /secret.*not found/i.test(msg)) {
    return `[AWS_SECRET_NOT_FOUND] Secret "${cfg.secretName}" not found in ${cfg.awsRegion} / account ${cfg.awsAccountId}. ${msg}`;
  }

  return `[AWS_ERROR] ${msg}`;
}

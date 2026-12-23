/**
 * Igloo on Railway: an instance, the main site, a test account server, and what
 * they keep. Read README.md in this folder first.
 *
 *   railway config plan  --file deploy/railway/railway.ts
 *   railway config apply --file deploy/railway/railway.ts
 *
 * Drop the services you don't want from `resources` at the end: someone who
 * publishes data needs only the instance, its disk and its bucket.
 */
import { bucket, defineRailway, github, project, service, volume } from "railway/iac";

/** Makes this file own only what it declares, so applying it can't delete anything else. */
export const partial = "igloo";

const REPO = "cldixon/igloo";
const BRANCH = "main";

/** Set by hand in the dashboard. Applying this file never touches them. */
const BY_HAND = [
  "RAILWAY_*",
  "main-site/IGLOO_ADMIN_DIDS",
  "main-site/IGLOO_REPORT_EMAIL",
  // "on" only for the one production main site.
  "main-site/IGLOO_JETSTREAM*",
  // While testing with accounts from the test server.
  "*/IGLOO_HANDLE_*",
  "test-pds/PDS_INVITE_REQUIRED",
];

/** Random, made on the first apply and kept. Sealed: nobody can read it back. */
const hex64 = { generator: '${{secret(64, "0123456789abcdef")}}', isSealed: true };
/** What every service has in common: one copy, one disk, no overlap. */
const deploy = {
  numReplicas: 1,
  // A deploy without its disk would lose everything on the next one.
  requiredMountPath: "/data",
  sleepApplication: false,
  restartPolicyType: "ON_FAILURE",
  restartPolicyMaxRetries: 10,
  healthcheckTimeout: 60,
  drainingSeconds: 20,
} as const;
const image = (name: string, ...watch: string[]) => ({
  builder: "DOCKERFILE" as const,
  dockerfilePath: `deploy/${name}/Dockerfile`,
  watchPatterns: [`deploy/${name}/**`, "deploy/entrypoint.sh", ...watch],
});
const memory = (gigabytes: number) => ({
  limitOverride: { containers: { memoryBytes: gigabytes * 1024 ** 3 } },
});

export default defineRailway(() => {
  const source = github(REPO, { branch: BRANCH });

  // Always private on Railway. Readers get links that last five minutes, which is
  // why any site may GET: without a link there is nothing to get.
  const files = bucket("Bucket", {
    region: "iad",
    corsRules: [
      {
        origins: ["*"],
        methods: ["GET", "HEAD", "PUT"],
        allowedHeaders: ["*"],
        exposedHeaders: ["ETag", "Content-Range", "Accept-Ranges"],
        maxAgeSeconds: 3600,
      },
    ],
  });

  const instanceDisk = volume("instance-data", { sizeMB: 1024 });
  const instance = service("instance", {
    source,
    build: image("instance", "instance/**", "packages/**", "bun.lock"),
    deploy: { ...deploy, ...memory(1), healthcheckPath: "/healthz" },
    volumeMounts: { "/data": { ...instanceDisk, backupSchedules: ["DAILY", "WEEKLY"] } },
    env: {
      PORT: "8080",
      IGLOO_PUBLIC_URL: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      IGLOO_SECRET: hex64,
      // Not sealed: you have to read it once, to claim the instance.
      IGLOO_SETUP_CODE: { generator: "${{secret(20)}}" },
      IGLOO_S3_ENDPOINT: "${{Bucket.ENDPOINT}}",
      IGLOO_S3_REGION: "${{Bucket.REGION}}",
      IGLOO_S3_BUCKET: "${{Bucket.BUCKET}}",
      IGLOO_S3_ACCESS_KEY_ID: "${{Bucket.ACCESS_KEY_ID}}",
      IGLOO_S3_SECRET_ACCESS_KEY: "${{Bucket.SECRET_ACCESS_KEY}}",
      // Leave this line out to be listed on Igloo's own site.
      IGLOO_MAIN_SITE: "https://${{main-site.RAILWAY_PUBLIC_DOMAIN}}",
    },
  });

  const mainSiteDisk = volume("main-site-data", { sizeMB: 1024 });
  const mainSite = service("main-site", {
    source,
    build: image("main-site", "appview/**", "packages/**", "bun.lock"),
    deploy: { ...deploy, ...memory(1), healthcheckPath: "/healthz" },
    // Who was approved and what was hidden exists nowhere else.
    volumeMounts: { "/data": { ...mainSiteDisk, backupSchedules: ["DAILY", "WEEKLY"] } },
    env: {
      PORT: "8080",
      IGLOO_PUBLIC_URL: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      IGLOO_SECRET: hex64,
    },
  });

  const testPdsDisk = volume("test-pds-data", { sizeMB: 1024 });
  const testPds = service("test-pds", {
    source,
    build: image("test-pds"),
    deploy: { ...deploy, ...memory(1), healthcheckPath: "/xrpc/_health" },
    volumeMounts: { "/data": testPdsDisk },
    env: {
      PORT: "8080",
      PDS_HOSTNAME: "${{RAILWAY_PUBLIC_DOMAIN}}",
      PDS_JWT_SECRET: hex64,
      PDS_ADMIN_PASSWORD: { generator: "${{secret(32)}}" },
      PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: hex64,
    },
  });

  return project("igloo", {
    resources: [
      ...[files, instanceDisk, instance],
      ...[mainSiteDisk, mainSite],
      ...[testPdsDisk, testPds],
    ],
    variables: { ignore: BY_HAND },
  });
});

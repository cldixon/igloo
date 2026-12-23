/**
 * What someone agrees to before their first publish on a shared instance.
 *
 * DRAFT. This is product wording, not legal advice, and no lawyer has read it.
 * It must be reviewed before uploads are turned on for people other than the
 * instance's admins.
 *
 * Change `version` whenever the meaning changes: everyone is then asked again.
 * What was accepted, and when, is kept with each account and each version.
 */
export const TERMS = {
  version: "2026-12-draft-1",
  title: "Before you publish here",
  draft: true,
  text: [
    "Your data stays yours. Publishing here gives this instance permission to store your files and hand them to the people you allow, and nothing more. The licence you choose decides what others may do with them.",
    "Public means public. Anyone can find, download and keep a public dataset. Unpublishing stops new downloads; it can't take back copies people already have.",
    "Publish only what you may share. No illegal content, nothing you don't have the rights to, and no personal data about other people unless you are allowed to publish it.",
    "Files can be hidden or removed. If something is reported or breaks these terms, whoever runs this instance can hide or delete it, or close your access here, without notice.",
    "Keep your own copy. This is not a backup. Files can be lost and this instance can stop at any time, with no promise that anything stays available.",
  ].join("\n\n"),
} as const;

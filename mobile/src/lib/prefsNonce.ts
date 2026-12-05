// Re-export shim. The vault-prefs "changed" nonce lives in
// `@myne/client-core/prefsNonce`, shared by desktop and mobile, so the two
// clients cannot answer the batching question differently (myne-md/myne#97).
export * from "@myne/client-core/prefsNonce";

/** Canonical Microsoft Store identity and deep links for HermOS IDE.
 * Dependency-free so both the URL opener and the updater can share it. */
export const MSSTORE_PRODUCT_ID = "9NJXKNSS00WQ";
export const MSSTORE_URL = `https://apps.microsoft.com/detail/${MSSTORE_PRODUCT_ID}`;
export const MSSTORE_PDP_URI = `ms-windows-store://pdp/?ProductId=${MSSTORE_PRODUCT_ID}`;
export const MSSTORE_UPDATES_URI = "ms-windows-store://downloadsandupdates";

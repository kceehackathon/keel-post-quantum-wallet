// The SDK is plain CommonJS with JSDoc; it is typed loosely here on purpose (its own tests pin its behaviour).
declare module "keel-sdk/app" { const m: any; export default m; }
declare module "keel-sdk/approver" { const m: any; export default m; }
declare module "keel-sdk/shared" { const m: any; export default m; }
declare module "keel-sdk/inpage" { export const createInpageProvider: any; export const qoreCosmos: any; export const registerOwnKey: any; export const uqorBalance: any; }
declare module "keel-sdk/qore-cosmos" { const m: any; export = m; }
declare module "@keel/manifest" { const m: any; export default m; }

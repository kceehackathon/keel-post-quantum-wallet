// The app's KeelClient: the SDK client (per-call gas policy, fresh nonces, openAndLogin, error mapping, claims) plus
// the two "close the login too, but never let that undo the contract step" helpers the screens use.
import sdk from "keel-sdk/app";

const { KeelClient } = sdk.client;

export type SendRecord = { hash: string; gasLimit: bigint; estimate: bigint; strong: boolean; fn: string };

export class AppClient extends KeelClient {
  constructor(o: any) { super(o); }

  /**
   * Freeze: first the contract (wallet key alone, works at once), then try to close the login window too. If the
   * Approver is not at hand, the freeze still stands: nothing can leave a frozen account.
   */
  async freezeNow(): Promise<{ frozen: any; windowClosed: boolean; closeError?: any }> {
    const frozen = await this._eSend("freeze", []);
    if (!this.session) return { frozen, windowClosed: false };
    try {
      await this._windowTx(() => this.session.closeWindow({ address: this.address, coSign: this._coSignFor("window-close") }));
      return { frozen, windowClosed: true };
    } catch (closeError) {
      return { frozen, windowClosed: false, closeError };
    }
  }

  /**
   * CANCEL with the Approver (EQ): works while frozen or logged out of Keel. The transaction still needs an open chain
   * login, so one is opened first when there is none (a separate approval, like unfreeze).
   */
  async cancelWithApprover(heldId: bigint) {
    if (this.session) await this.ensureWindow();
    return this.cancel(heldId, { strong: true });
  }

  /** Close the chain login only (Approver co-signs MsgCloseEVMWindow); for when the Keel session already ended. */
  async closeLogin() {
    if (!this.session) throw new Error("no chain login on this network");
    return this._windowTx(() => this.session.closeWindow({ address: this.address, coSign: this._coSignFor("window-close") }));
  }

  /** Log out: end the contract session (wallet key), then close the login window (Approver). */
  async logoutNow(): Promise<{ ended: any; windowClosed: boolean; closeError?: any }> {
    const ended = await this._eSend("endSession", []);
    if (!this.session) return { ended, windowClosed: false };
    try {
      await this._windowTx(() => this.session.closeWindow({ address: this.address, coSign: this._coSignFor("window-close") }));
      return { ended, windowClosed: true };
    } catch (closeError) {
      return { ended, windowClosed: false, closeError };
    }
  }
}

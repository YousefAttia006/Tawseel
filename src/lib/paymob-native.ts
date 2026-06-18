import { registerPlugin } from '@capacitor/core';

export interface PaymobPayOptions {
  publicKey: string;
  clientSecret: string;
  showSaveCard?: boolean;
  saveCardDefault?: boolean;
}

export interface PaymobPayResult {
  status: 'successful' | 'rejected' | 'pending' | 'unknown';
  transactionId?: string;
  errorMessage?: string;
}

export interface PaymobNativePlugin {
  pay(options: PaymobPayOptions): Promise<PaymobPayResult>;
}

const PaymobNative = registerPlugin<PaymobNativePlugin>('Paymob');
export default PaymobNative;

package com.tawseeldelivery.app;

import android.graphics.Color;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import com.paymob.paymob_sdk.PaymobSdk;
import com.paymob.paymob_sdk.ui.PaymobSdkListener;
import java.util.HashMap;

@CapacitorPlugin(name = "Paymob")
public class PaymobPlugin extends Plugin implements PaymobSdkListener {

    private PluginCall pendingCall;

    @PluginMethod
    public void pay(PluginCall call) {
        String publicKey    = call.getString("publicKey", "");
        String clientSecret = call.getString("clientSecret", "");
        Boolean showSaveCard    = call.getBoolean("showSaveCard", false);
        Boolean saveCardDefault = call.getBoolean("saveCardDefault", false);

        if (publicKey.isEmpty() || clientSecret.isEmpty()) {
            call.reject("publicKey and clientSecret are required");
            return;
        }

        pendingCall = call;

        getActivity().runOnUiThread(() -> {
            PaymobSdk sdk = new PaymobSdk.Builder(
                getActivity(),
                clientSecret,
                publicKey,
                this
            )
            .setButtonBackgroundColor(Color.parseColor("#00C878"))
            .setButtonTextColor(Color.WHITE)
            .showSaveCard(showSaveCard != null && showSaveCard)
            .saveCardByDefault(saveCardDefault != null && saveCardDefault)
            .build();

            sdk.start();
        });
    }

    @Override
    public void onSuccess(HashMap<String, String> transactionDetails) {
        if (pendingCall == null) return;
        JSObject result = new JSObject();
        result.put("status", "successful");
        String txId = transactionDetails != null ? transactionDetails.get("id") : null;
        if (txId != null) result.put("transactionId", txId);
        pendingCall.resolve(result);
        pendingCall = null;
    }

    @Override
    public void onFailure(String message) {
        if (pendingCall == null) return;
        JSObject result = new JSObject();
        result.put("status", "rejected");
        result.put("errorMessage", message != null && !message.isEmpty() ? message : "Payment was declined");
        pendingCall.resolve(result);
        pendingCall = null;
    }

    @Override
    public void onPending() {
        if (pendingCall == null) return;
        JSObject result = new JSObject();
        result.put("status", "pending");
        pendingCall.resolve(result);
        pendingCall = null;
    }
}

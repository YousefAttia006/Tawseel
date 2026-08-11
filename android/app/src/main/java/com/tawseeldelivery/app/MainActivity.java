package com.tawseeldelivery.app;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(PaymobPlugin.class);
        super.onCreate(savedInstanceState);
    }
}

#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

// Registers PaymobPlugin with Capacitor so it is discoverable from JavaScript.
CAP_PLUGIN(PaymobPlugin, "Paymob",
    CAP_PLUGIN_METHOD(pay, CAPPluginReturnPromise);
)

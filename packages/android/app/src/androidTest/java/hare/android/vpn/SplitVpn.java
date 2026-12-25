package hare.android.vpn;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.net.VpnService;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import java.io.IOException;

/**
 * A real VPN for the tests. Like Tailscale it is the network of every app but takes only the traffic to its own addresses;
 * the rest goes on below it. In Java, because Kotlin's library is in the app's package and not in the one of the tests.
 */
public final class SplitVpn extends VpnService {
    private static ParcelFileDescriptor tunnel;

    private static final ServiceConnection CONNECTION = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {}

        @Override
        public void onServiceDisconnected(ComponentName name) {}
    };

    @Override
    public void onCreate() {
        super.onCreate();
        // Addresses set aside for measurements (RFC 2544).
        tunnel = new Builder().setSession("Hare test").addAddress("198.18.0.1", 32).addRoute("198.18.0.0", 15).establish();
    }

    /** `am broadcast … --ez on true`, after `appops set … ACTIVATE_VPN allow`, which stands in for the user's consent. */
    public static final class Switch extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            Context app = context.getApplicationContext();
            if (intent.getBooleanExtra("on", false)) {
                VpnService.prepare(app);
                app.bindService(new Intent(app, SplitVpn.class), CONNECTION, Context.BIND_AUTO_CREATE);
                return;
            }
            try {
                tunnel.close();
            } catch (IOException error) {
                throw new IllegalStateException(error);
            }
            app.unbindService(CONNECTION);
        }
    }
}

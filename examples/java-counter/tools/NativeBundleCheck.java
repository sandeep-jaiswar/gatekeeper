import com.example.counter.gate.CounterEvent;
import com.example.counter.gate.CounterModel;
import com.example.counter.gate.CounterNativeModel;
import com.example.counter.gate.CounterResult;

/**
 * Smoke test for the bundled native path: a jar holding META-INF/native/<platform>/ must load the runtime and the JNI
 * library with no java.library.path. Prints the results of a fixed event sequence for the caller to compare.
 */
public final class NativeBundleCheck {
    public static void main(String[] args) {
        CounterModel model = new CounterNativeModel();
        CounterResult start = model.apply(new CounterEvent.Start());
        CounterResult tick = model.apply(new CounterEvent.Tick(1));
        System.out.println("start applied=" + start.applied() + " state=" + start.state());
        System.out.println("tick applied=" + tick.applied() + " state=" + tick.state());
        if (!start.applied() || !tick.applied()) {
            throw new AssertionError("the bundled native model rejected a valid event");
        }
    }
}

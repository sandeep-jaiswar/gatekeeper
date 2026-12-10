import org.junit.platform.launcher.Launcher;
import org.junit.platform.launcher.LauncherDiscoveryRequest;
import org.junit.platform.launcher.TestExecutionListener;
import org.junit.platform.launcher.TestIdentifier;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;
import org.junit.platform.launcher.listeners.SummaryGeneratingListener;
import org.junit.platform.launcher.listeners.TestExecutionSummary;

import java.io.PrintWriter;

import static org.junit.platform.engine.discovery.DiscoverySelectors.selectClass;

/**
 * A minimal console launcher for the sample, built on the JUnit Platform Launcher API that the console jar wraps.
 * Runs the named test classes, prints each failure with its message, and exits 1 when any test fails.
 *
 * <pre>java -cp ... RunTests com.example.counter.CounterImplConformanceTest</pre>
 */
public final class RunTests {
    public static void main(String[] args) {
        LauncherDiscoveryRequestBuilder request = LauncherDiscoveryRequestBuilder.request();
        for (String name : args) request.selectors(selectClass(name));
        LauncherDiscoveryRequest discovery = request.build();

        Launcher launcher = LauncherFactory.create();
        SummaryGeneratingListener summary = new SummaryGeneratingListener();
        TestExecutionListener printer = new TestExecutionListener() {
            @Override
            public void executionFinished(TestIdentifier id, org.junit.platform.engine.TestExecutionResult result) {
                if (id.isTest()) {
                    System.out.println((result.getStatus() == org.junit.platform.engine.TestExecutionResult.Status.SUCCESSFUL
                            ? "PASS " : "FAIL ") + id.getDisplayName());
                    result.getThrowable().ifPresent(t -> System.out.println("     " + t.getMessage()));
                }
            }
        };
        launcher.execute(discovery, summary, printer);

        TestExecutionSummary s = summary.getSummary();
        PrintWriter out = new PrintWriter(System.out, true);
        out.printf("tests found: %d, succeeded: %d, failed: %d%n",
                s.getTestsFoundCount(), s.getTestsSucceededCount(), s.getTestsFailedCount());
        System.exit(s.getTotalFailureCount() == 0 && s.getTestsFoundCount() > 0 ? 0 : 1);
    }
}

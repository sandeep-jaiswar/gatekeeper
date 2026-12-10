package com.example.counter;

import com.example.counter.gate.CounterConformanceTest;

/**
 * The only test code the team writes: it hands the generated conformance test a factory for the implementation.
 * JUnit runs one dynamic test per line of every trace file.
 */
public class CounterImplConformanceTest extends CounterConformanceTest {
    public CounterImplConformanceTest() {
        super(CounterImpl::new);
    }
}

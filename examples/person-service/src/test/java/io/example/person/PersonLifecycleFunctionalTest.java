package io.example.person;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.DynamicTest.dynamicTest;

/**
 * Functional test: every trace in spec/person-traces (the gatekeeper lifecycle spec) is replayed step by step through
 * the REST API. Each step's event is sent to the person's lifecycle endpoint; an Applied step must return 200 with the
 * expected status, a Rejected step must return 409, and the stored status must match the trace after every step.
 */
@SpringBootTest
@AutoConfigureMockMvc
class PersonLifecycleFunctionalTest {

	private static final String BASE = "/api/persons";
	private static final Path TRACES = Path.of("../../spec/person-traces");

	@Autowired
	private MockMvc mvc;

	@Autowired
	private PersonRepository repository;

	@Autowired
	private ObjectMapper json;

	@TestFactory
	List<DynamicTest> everyTraceReplaysThroughTheRestApi() throws IOException {
		List<Path> traces;
		try (var files = Files.list(TRACES)) {
			traces = files.filter(p -> p.toString().endsWith(".json")).sorted().toList();
		}
		return traces.stream()
				.map(p -> dynamicTest(p.getFileName().toString(), () -> replay(p)))
				.toList();
	}

	private void replay(Path file) throws Exception {
		repository.deleteAll();
		JsonNode trace = json.readTree(Files.readString(file));
		long id = createPerson(file.getFileName().toString());

		for (JsonNode step : trace.get("steps")) {
			String event = step.get("event").asText();
			JsonNode expect = step.get("expect");
			String expectedResult = expect.get("result").asText();
			String expectedStatus = expect.get("state").get("status").asText();
			String path = BASE + "/" + id + "/" + event.toLowerCase(Locale.ROOT);

			switch (expectedResult) {
				case "Applied" -> mvc.perform(post(path))
						.andExpect(status().isOk())
						.andExpect(jsonPath("$.status").value(expectedStatus));
				case "Rejected" -> mvc.perform(post(path))
						.andExpect(status().isConflict())
						.andExpect(jsonPath("$.status").value(409));
				default -> throw new IllegalStateException("unknown result " + expectedResult);
			}
			mvc.perform(get(BASE + "/" + id))
					.andExpect(status().isOk())
					.andExpect(jsonPath("$.status").value(expectedStatus));
		}
	}

	private static final AtomicInteger SEQ = new AtomicInteger();

	private long createPerson(String trace) throws Exception {
		String email = "trace-" + SEQ.incrementAndGet() + "@example.com";
		String body = "{\"name\":\"" + trace.replace(".json", "") + "\",\"email\":\"" + email + "\",\"age\":30}";
		String response = mvc.perform(post(BASE).contentType(MediaType.APPLICATION_JSON).content(body))
				.andExpect(status().isCreated())
				.andExpect(jsonPath("$.status").value("ACTIVE"))
				.andReturn().getResponse().getContentAsString();
		return json.readTree(response).get("id").asLong();
	}
}

package io.example.person;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.matchesPattern;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

@SpringBootTest
@AutoConfigureMockMvc
class PersonControllerTest {

	private static final String BASE = "/api/persons";

	@Autowired
	private MockMvc mvc;

	@Autowired
	private PersonRepository repository;

	@BeforeEach
	void clean() {
		repository.deleteAll();
	}

	@Test
	void createReturns201WithLocationAndBody() throws Exception {
		mvc.perform(post(BASE).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Ada\",\"email\":\"ada@example.com\",\"age\":36}"))
				.andExpect(status().isCreated())
				.andExpect(header().string("Location", matchesPattern(".*" + BASE + "/\\d+")))
				.andExpect(jsonPath("$.id").isNumber())
				.andExpect(jsonPath("$.name").value("Ada"))
				.andExpect(jsonPath("$.email").value("ada@example.com"))
				.andExpect(jsonPath("$.age").value(36));
	}

	@Test
	void listReturnsAllPersons() throws Exception {
		create("Ada", "ada@example.com", 36);
		create("Alan", "alan@example.com", 41);

		mvc.perform(get(BASE))
				.andExpect(status().isOk())
				.andExpect(jsonPath("$.length()").value(2))
				.andExpect(jsonPath("$[1].name").value("Alan"));
	}

	@Test
	void getReturnsOnePerson() throws Exception {
		long id = create("Ada", "ada@example.com", 36);

		mvc.perform(get(BASE + "/" + id))
				.andExpect(status().isOk())
				.andExpect(jsonPath("$.email").value("ada@example.com"));
	}

	@Test
	void getUnknownIdReturns404ProblemDetail() throws Exception {
		mvc.perform(get(BASE + "/999"))
				.andExpect(status().isNotFound())
				.andExpect(jsonPath("$.status").value(404))
				.andExpect(jsonPath("$.detail").value("person 999 not found"));
	}

	@Test
	void updateReplacesFields() throws Exception {
		long id = create("Ada", "ada@example.com", 36);

		mvc.perform(put(BASE + "/" + id).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Ada Lovelace\",\"email\":\"ada@example.com\",\"age\":37}"))
				.andExpect(status().isOk())
				.andExpect(jsonPath("$.name").value("Ada Lovelace"))
				.andExpect(jsonPath("$.age").value(37));
	}

	@Test
	void updateKeepingOwnEmailIsAllowed() throws Exception {
		long id = create("Ada", "ada@example.com", 36);

		mvc.perform(put(BASE + "/" + id).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Ada\",\"email\":\"ada@example.com\",\"age\":36}"))
				.andExpect(status().isOk());
	}

	@Test
	void updateUnknownIdReturns404() throws Exception {
		mvc.perform(put(BASE + "/999").contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Ada\",\"email\":\"ada@example.com\",\"age\":36}"))
				.andExpect(status().isNotFound());
	}

	@Test
	void deleteRemovesThePerson() throws Exception {
		long id = create("Ada", "ada@example.com", 36);

		mvc.perform(delete(BASE + "/" + id)).andExpect(status().isNoContent());
		mvc.perform(get(BASE + "/" + id)).andExpect(status().isNotFound());
		assertThat(repository.count()).isZero();
	}

	@Test
	void deleteUnknownIdReturns404() throws Exception {
		mvc.perform(delete(BASE + "/999")).andExpect(status().isNotFound());
	}

	@Test
	void invalidBodyReturns400() throws Exception {
		mvc.perform(post(BASE).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"\",\"email\":\"not-an-email\",\"age\":200}"))
				.andExpect(status().isBadRequest());
		assertThat(repository.count()).isZero();
	}

	@Test
	void duplicateEmailReturns409() throws Exception {
		create("Ada", "ada@example.com", 36);

		mvc.perform(post(BASE).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Other\",\"email\":\"ada@example.com\",\"age\":20}"))
				.andExpect(status().isConflict())
				.andExpect(jsonPath("$.status").value(409));
	}

	@Test
	void updateToAnotherPersonsEmailReturns409() throws Exception {
		create("Ada", "ada@example.com", 36);
		long alan = create("Alan", "alan@example.com", 41);

		mvc.perform(put(BASE + "/" + alan).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"Alan\",\"email\":\"ada@example.com\",\"age\":41}"))
				.andExpect(status().isConflict());
	}

	private long create(String name, String email, int age) throws Exception {
		MvcResult result = mvc.perform(post(BASE).contentType(MediaType.APPLICATION_JSON)
						.content("{\"name\":\"" + name + "\",\"email\":\"" + email + "\",\"age\":" + age + "}"))
				.andExpect(status().isCreated())
				.andReturn();
		String body = result.getResponse().getContentAsString();
		return Long.parseLong(body.replaceAll(".*\"id\":(\\d+).*", "$1"));
	}
}

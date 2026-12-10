package io.example.person;

import java.net.URI;
import java.util.List;

import jakarta.validation.Valid;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.support.ServletUriComponentsBuilder;

@RestController
@RequestMapping("/api/persons")
public class PersonController {

	private final PersonService service;

	public PersonController(PersonService service) {
		this.service = service;
	}

	@GetMapping
	public List<PersonResponse> list() {
		return service.findAll();
	}

	@GetMapping("/{id}")
	public PersonResponse get(@PathVariable Long id) {
		return service.findById(id);
	}

	@PostMapping
	public ResponseEntity<PersonResponse> create(@Valid @RequestBody PersonRequest request) {
		PersonResponse created = service.create(request);
		URI location = ServletUriComponentsBuilder.fromCurrentRequest()
				.path("/{id}")
				.buildAndExpand(created.id())
				.toUri();
		return ResponseEntity.created(location).body(created);
	}

	@PutMapping("/{id}")
	public PersonResponse update(@PathVariable Long id, @Valid @RequestBody PersonRequest request) {
		return service.update(id, request);
	}

	@DeleteMapping("/{id}")
	public ResponseEntity<Void> delete(@PathVariable Long id) {
		service.delete(id);
		return ResponseEntity.noContent().build();
	}

	/** Lifecycle events. 409 if the lifecycle model rejects the event in the current state. */
	@PostMapping("/{id}/suspend")
	public PersonResponse suspend(@PathVariable Long id) {
		return service.suspend(id);
	}

	@PostMapping("/{id}/reactivate")
	public PersonResponse reactivate(@PathVariable Long id) {
		return service.reactivate(id);
	}

	@PostMapping("/{id}/archive")
	public PersonResponse archive(@PathVariable Long id) {
		return service.archive(id);
	}
}

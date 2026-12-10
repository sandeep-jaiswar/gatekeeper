package io.example.person;

import io.example.person.lifecycle.State;

public record PersonResponse(Long id, String name, String email, Integer age, State status) {

	static PersonResponse from(Person person) {
		return new PersonResponse(person.getId(), person.getName(), person.getEmail(), person.getAge(),
				person.getStatus());
	}
}

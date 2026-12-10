package io.example.person;

public class PersonNotFoundException extends RuntimeException {

	public PersonNotFoundException(Long id) {
		super("person " + id + " not found");
	}
}

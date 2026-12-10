package io.example.person;

public class DuplicateEmailException extends RuntimeException {

	public DuplicateEmailException(String email) {
		super("a person with email " + email + " already exists");
	}
}

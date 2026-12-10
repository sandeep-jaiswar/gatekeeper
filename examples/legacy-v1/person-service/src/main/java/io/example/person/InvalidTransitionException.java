package io.example.person;

import io.example.person.lifecycle.State;

/** Raised when the lifecycle model rejects an event for the person's current state. */
public class InvalidTransitionException extends RuntimeException {

	public InvalidTransitionException(Long id, String event, State current) {
		super("person " + id + " cannot apply " + event + " while " + current);
	}
}

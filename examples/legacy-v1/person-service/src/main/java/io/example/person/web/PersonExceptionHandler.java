package io.example.person.web;

import io.example.person.DuplicateEmailException;
import io.example.person.InvalidTransitionException;
import io.example.person.PersonNotFoundException;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

/** Maps person errors to RFC 9457 problem responses. Validation errors use Spring's own handling. */
@RestControllerAdvice
public class PersonExceptionHandler {

	@ExceptionHandler(PersonNotFoundException.class)
	ProblemDetail notFound(PersonNotFoundException ex) {
		return ProblemDetail.forStatusAndDetail(HttpStatus.NOT_FOUND, ex.getMessage());
	}

	@ExceptionHandler(DuplicateEmailException.class)
	ProblemDetail duplicate(DuplicateEmailException ex) {
		return ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT, ex.getMessage());
	}

	@ExceptionHandler(InvalidTransitionException.class)
	ProblemDetail invalidTransition(InvalidTransitionException ex) {
		return ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT, ex.getMessage());
	}
}

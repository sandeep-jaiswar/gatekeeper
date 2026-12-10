package io.example.person;

import java.util.List;

import io.example.person.lifecycle.PersonLifecycle;
import io.example.person.lifecycle.PersonLifecycleEvent;
import io.example.person.lifecycle.PersonLifecycleResult;
import io.example.person.lifecycle.PersonLifecycleState;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional
public class PersonService {

	private final PersonRepository repository;

	public PersonService(PersonRepository repository) {
		this.repository = repository;
	}

	@Transactional(readOnly = true)
	public List<PersonResponse> findAll() {
		return repository.findAll().stream().map(PersonResponse::from).toList();
	}

	@Transactional(readOnly = true)
	public PersonResponse findById(Long id) {
		return PersonResponse.from(load(id));
	}

	public PersonResponse create(PersonRequest request) {
		ensureEmailFree(request.email(), null);
		Person saved = repository.save(new Person(request.name(), request.email(), request.age()));
		return PersonResponse.from(saved);
	}

	public PersonResponse update(Long id, PersonRequest request) {
		Person person = load(id);
		ensureEmailFree(request.email(), id);
		person.update(request.name(), request.email(), request.age());
		return PersonResponse.from(person);
	}

	public void delete(Long id) {
		repository.delete(load(id));
	}

	public PersonResponse suspend(Long id) {
		return transition(id, PersonLifecycleEvent.SUSPEND);
	}

	public PersonResponse reactivate(Long id) {
		return transition(id, PersonLifecycleEvent.REACTIVATE);
	}

	public PersonResponse archive(Long id) {
		return transition(id, PersonLifecycleEvent.ARCHIVE);
	}

	/** Every status change goes through the Lean-compiled model; a rejected event changes nothing. */
	private PersonResponse transition(Long id, PersonLifecycleEvent event) {
		Person person = load(id);
		PersonLifecycleState current = new PersonLifecycleState(person.getStatus());
		PersonLifecycleResult result = switch (event) {
			case SUSPEND -> PersonLifecycle.suspend(current);
			case REACTIVATE -> PersonLifecycle.reactivate(current);
			case ARCHIVE -> PersonLifecycle.archive(current);
		};
		return switch (result) {
			case PersonLifecycleResult.Applied applied -> {
				person.changeStatus(applied.next().status());
				yield PersonResponse.from(person);
			}
			case PersonLifecycleResult.Rejected rejected ->
					throw new InvalidTransitionException(id, event.specName(), person.getStatus());
		};
	}

	private Person load(Long id) {
		return repository.findById(id).orElseThrow(() -> new PersonNotFoundException(id));
	}

	private void ensureEmailFree(String email, Long ownId) {
		boolean taken = ownId == null
				? repository.existsByEmail(email)
				: repository.existsByEmailAndIdNot(email, ownId);
		if (taken) {
			throw new DuplicateEmailException(email);
		}
	}
}

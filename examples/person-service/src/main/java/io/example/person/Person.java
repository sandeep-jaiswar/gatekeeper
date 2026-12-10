package io.example.person;

import io.example.person.lifecycle.PersonLifecycle;
import io.example.person.lifecycle.State;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "persons")
public class Person {

	@Id
	@GeneratedValue(strategy = GenerationType.IDENTITY)
	private Long id;

	@Column(nullable = false, length = 100)
	private String name;

	@Column(nullable = false, unique = true, length = 255)
	private String email;

	@Column(nullable = false)
	private Integer age;

	/** Lifecycle state; only changed through the generated PersonLifecycle binding. */
	@Enumerated(EnumType.STRING)
	@Column(nullable = false, length = 20)
	private State status;

	protected Person() {
		// for JPA
	}

	public Person(String name, String email, Integer age) {
		this.name = name;
		this.email = email;
		this.age = age;
		this.status = PersonLifecycle.initial().status();
	}

	public State getStatus() {
		return status;
	}

	void changeStatus(State next) {
		this.status = next;
	}

	public Long getId() {
		return id;
	}

	public String getName() {
		return name;
	}

	public String getEmail() {
		return email;
	}

	public Integer getAge() {
		return age;
	}

	void update(String name, String email, Integer age) {
		this.name = name;
		this.email = email;
		this.age = age;
	}
}

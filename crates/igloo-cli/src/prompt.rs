//! Asking questions. A trait, so that tests can answer.

use std::io::{self, IsTerminal, Write};

use anyhow::{Result, bail};

pub trait Prompt {
    /// One line. An empty one means the default, if there is one.
    fn line(&mut self, question: &str) -> Result<String>;
    /// One line that is not shown.
    fn secret(&mut self, question: &str) -> Result<String>;
    /// Whether anyone is there to answer.
    fn is_interactive(&self) -> bool;

    /// Ask until there is an answer.
    fn ask(&mut self, question: &str, default: Option<&str>) -> Result<String> {
        let shown = match default {
            Some(default) => format!("{question} [{default}]: "),
            None => format!("{question}: "),
        };
        loop {
            let answer = self.line(&shown)?;
            match (answer.trim(), default) {
                ("", Some(default)) => return Ok(default.into()),
                ("", None) => {}
                (answer, _) => return Ok(answer.into()),
            }
        }
    }

    /// Choose one of a list. Returns its index.
    fn choose(&mut self, question: &str, options: &[String]) -> Result<usize> {
        for (at, option) in options.iter().enumerate() {
            crate::output::note(format!("{:>3}. {option}", at + 1));
        }
        loop {
            let answer = self.ask(question, None)?;
            let number = answer.parse::<usize>().ok();
            let number = number.and_then(|n| n.checked_sub(1));
            let found = number
                .filter(|at| *at < options.len())
                .or_else(|| options.iter().position(|option| *option == answer));
            if let Some(found) = found {
                return Ok(found);
            }
            crate::output::note(format!("Enter a number from 1 to {}.", options.len()));
        }
    }

    fn confirm(&mut self, question: &str) -> Result<bool> {
        let answer = self.line(&format!("{question} [y/N] "))?;
        Ok(matches!(
            answer.trim().to_ascii_lowercase().as_str(),
            "y" | "yes"
        ))
    }
}

/// Questions go to standard error, so that standard output has only the result.
pub struct Terminal;

impl Prompt for Terminal {
    fn line(&mut self, question: &str) -> Result<String> {
        let mut err = io::stderr().lock();
        write!(err, "{question}")?;
        err.flush()?;
        let mut answer = String::new();
        if io::stdin().read_line(&mut answer)? == 0 {
            bail!("stopped");
        }
        Ok(answer)
    }

    fn secret(&mut self, question: &str) -> Result<String> {
        Ok(rpassword::prompt_password(question)?)
    }

    fn is_interactive(&self) -> bool {
        io::stdin().is_terminal() && io::stderr().is_terminal()
    }
}

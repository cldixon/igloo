//! Password sign-in, saved in a file, and what it is for.

mod common;

use std::sync::{Arc, atomic::Ordering::SeqCst};

use common::{HANDLE, PASSWORD, READER_HANDLE, World, instance::*};
use igloo_core::{
    Error, IdentityConfig,
    auth::{Auth, CredentialStore, FindInstance, Kept},
    publish::{Details, MembersRequest, PlanOptions, plan},
};

#[tokio::test]
async fn password_and_token() {
    let world = World::new().await;
    // Local servers are off limits to accounts unless this is set, as for everything else.
    // SAFETY: the only test of this program.
    unsafe { std::env::set_var("IGLOO_ALLOW_LOOPBACK", "1") };
    let instance = Instance::start(world.network.clone()).await;
    let identity = IdentityConfig {
        plc_url: world.network_url.clone(),
        doh_url: "http://127.0.0.1:1/".into(),
        handle_resolver: Some(world.network_url.clone()),
    };
    let store = CredentialStore::new(world.dir.path().join("config"), false);
    let auth = Auth::new(store, &identity).unwrap();
    assert!(auth.session(None).await.unwrap().is_none());

    let handle = READER_HANDLE.parse().unwrap();
    let error = auth.login_password(&handle, "wrong").await.unwrap_err();
    assert!(matches!(error, Error::SignIn(_)), "{error}");
    assert!(
        auth.login_password(&handle, "app-app-app")
            .await
            .unwrap()
            .app_password
    );
    let signed_in = auth.login_password(&handle, PASSWORD).await.unwrap();
    assert!(!signed_in.app_password);
    let Kept::File(path) = signed_in.kept else {
        panic!("the keychain is off");
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    let (who, _) = auth.login_instance(&instance.url, TOKEN).await.unwrap();
    assert_eq!(who.handle.unwrap().as_str(), HANDLE);
    assert!(
        auth.login_instance(&instance.url, "igloo_pat_no")
            .await
            .is_err()
    );
    let owner = FindInstance::Owner(HANDLE.parse().unwrap());
    let tools = auth.instance(&owner).await.unwrap().unwrap();

    // The access token has expired by the time it is used, so it is refreshed.
    world.network.issued.fetch_add(1, SeqCst);
    let session = auth.session(None).await.unwrap().unwrap();
    let client = world.builder().session(session).build().unwrap();
    let slug = "usbr".parse().unwrap();
    let file = world.dir.path().join("a.txt");
    std::fs::write(&file, "secret").unwrap();
    let mut target = tools.target(None, &slug, true).await.unwrap();
    let options = PlanOptions::default();
    let mut plan = plan(&[file], &options, Arc::new(())).await.unwrap();
    let details = Details::default();
    let done = tools
        .publish_plan(None, &mut target, &mut plan, &details, Arc::new(()))
        .await
        .unwrap();
    assert!(done.private);
    let name = "maya.test/usbr";
    assert!(client.resolve(name).await.is_err());
    let mut request = MembersRequest {
        dataset: slug,
        add: vec![READER_HANDLE.into()],
        remove: vec![],
    };
    tools.update_members(&request).await.unwrap();
    let dataset = client.resolve(name).await.unwrap();
    assert_eq!(
        &dataset.open("a.txt").unwrap().read().await.unwrap()[..],
        b"secret"
    );
    std::mem::swap(&mut request.add, &mut request.remove);
    let update = tools.update_members(&request).await.unwrap();
    assert_eq!((update.members.len(), update.limits.link_seconds), (0, 300));
    assert!(client.resolve(name).await.is_err());

    auth.logout(&signed_in.account).await.unwrap();
    assert!(auth.session(None).await.unwrap().is_none());
    auth.store().remove_instance(&instance.url).await.unwrap();
    assert!(auth.instance(&owner).await.unwrap().is_none());
}
